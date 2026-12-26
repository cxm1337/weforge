import {
  collaborationEventSchema,
  collaborationPath,
  treeProtocol,
  type ClientUpdate,
} from "@weforge/protocol/collab";
import {
  workspacesPath,
  type WorkspaceDetail,
  type WorkspaceRole,
} from "@weforge/protocol/workspaces";
import * as Y from "yjs";
import type { PeerAwareness } from "./peer-awareness";
import { saveDraft, deleteDrafts, type Draft } from "./drafts";
import { requestTimeout } from "./request-timeout";

export type EditorState = {
  connection: "connecting" | "online" | "offline" | "blocked";
  pending: number;
  acknowledged: boolean;
  writable: boolean;
  message?: string;
  local?: "writing" | "saved" | "failed";
  cleanupFailed?: boolean;
  discard?: () => Promise<void>;
};

const remote = Symbol("server");
type PendingUpdate = {
  message: ClientUpdate;
  bytes: number;
  stored: Promise<number | undefined>;
};
const maxUpdateBytes = 1024 * 1024;

function encode(bytes: Uint8Array) {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  }
  return btoa(chunks.join(""));
}

function decode(encoded: string) {
  return Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
}

export function openEditorSession(
  workspaceId: string,
  fileId: string,
  role: WorkspaceRole,
  userId: string,
  restored: Draft[],
  doc: Y.Doc,
  onState: (state: EditorState) => void,
  awareness: PeerAwareness,
  onWorkspaceChange: () => void,
  onRevision: (revision: string) => void,
) {
  const pending = new Map<string, PendingUpdate>();
  for (const { id, message } of restored) {
    pending.set(message.updateId, {
      message,
      bytes: decode(message.update).length,
      stored: Promise.resolve(id),
    });
  }
  const writing = new Set<string>();
  const failed = new Set<string>();
  let localQueue = Promise.resolve();
  const controller = new AbortController();
  let socket: WebSocket | null = null;
  let timer: number | undefined;
  let cursorTimer: number | undefined;
  let retryMs = 500;
  let inFlight: string | undefined;
  let receivedSnapshot = false;
  let closed = false;
  let state: EditorState = {
    connection: "connecting",
    writable: false,
    pending: pending.size,
    acknowledged: false,
  };

  function publish(change: Partial<EditorState> = {}) {
    if (closed) return;
    const local = !pending.size
      ? undefined
      : failed.size
        ? "failed"
        : writing.size
          ? "writing"
          : "saved";
    state = { ...state, ...change, local, pending: pending.size };
    onState(state);
  }

  function publishCursor() {
    if (cursorTimer !== undefined || state.connection !== "online") return;
    cursorTimer = window.setTimeout(() => {
      cursorTimer = undefined;
      if (
        socket?.readyState !== WebSocket.OPEN ||
        state.connection !== "online"
      )
        return;
      socket.send(
        JSON.stringify({
          version: 1,
          type: "presence",
          selection: awareness.getLocalState()?.selection ?? null,
        }),
      );
    }, 100);
  }
  function clearPeers() {
    window.clearTimeout(cursorTimer);
    cursorTimer = undefined;
    awareness.leave();
  }
  function cursorChanged(_: unknown, origin: unknown) {
    if (origin === "local") publishCursor();
  }
  function disconnect() {
    clearPeers();
    const previous = socket;
    socket = null;
    inFlight = undefined;
    window.clearTimeout(timer);
    previous?.close();
  }

  function block(message: string) {
    disconnect();
    publish({
      connection: "blocked",
      writable: false,
      message,
      discard: receivedSnapshot && pending.size ? discard : undefined,
    });
  }

  // Permanently rejected updates (e.g. oversized pastes) must not keep
  // re-opening a read-only tab on every visit. Only a blocked socket may discard.
  async function discard() {
    if (closed || state.connection !== "blocked") return;
    publish({ discard: undefined });
    try {
      const keys = await Promise.all(
        Array.from(pending.values(), (item) => item.stored),
      );
      const ids = keys.filter((key): key is number => key !== undefined);
      if (ids.length) await deleteDrafts(ids);
      pending.clear();
      publish({
        acknowledged: false,
        message: "本机草稿已清除。请关闭并重新打开文件。",
      });
    } catch {
      publish({ message: "清除失败，请复制未保存的内容。", discard });
    }
  }

  function flush() {
    if (
      !state.writable ||
      state.connection !== "online" ||
      socket?.readyState !== WebSocket.OPEN ||
      inFlight
    )
      return;
    const next = pending.values().next().value;
    if (!next) return;
    if (next.bytes > maxUpdateBytes) {
      block("单次编辑超过 1 MiB，无法保存。请复制本地内容。");
      return;
    }
    inFlight = next.message.updateId;
    socket.send(JSON.stringify(next.message));
  }

  function localUpdate(bytes: Uint8Array, origin: unknown) {
    if (origin === remote) return;
    const updateId = crypto.randomUUID();
    const message: ClientUpdate = {
      version: 1,
      type: "update",
      updateId,
      update: encode(bytes),
    };
    writing.add(updateId);
    // Never persist a dependent Yjs update behind a missing local predecessor.
    const stored = localQueue
      .then(() =>
        failed.size
          ? undefined
          : saveDraft(userId, workspaceId, fileId, message),
      )
      .catch(() => undefined);
    pending.set(updateId, { bytes: bytes.length, message, stored });
    localQueue = stored.then((id) => {
      writing.delete(updateId);
      if (!pending.has(updateId)) return;
      if (id === undefined) failed.add(updateId);
      publish();
    });
    publish();
    flush();
  }

  function canReconnect() {
    return (
      !closed && !socket && state.connection !== "blocked" && navigator.onLine
    );
  }

  async function retryAfterClose() {
    publish({ connection: "offline" });
    if (!navigator.onLine) return;
    // Browsers hide handshake response codes. Resolve access loss through the
    // authenticated HTTP endpoint before retrying an opaque socket failure.
    const timeout = requestTimeout(4000, controller.signal);
    try {
      const response = await fetch(`${workspacesPath}/${workspaceId}`, {
        cache: "no-store",
        signal: timeout.signal,
      });
      if (!canReconnect()) return;
      if ([401, 403, 404].includes(response.status)) {
        block("登录或工作区访问权限已失效。");
        return;
      }
      if (response.ok) {
        const detail: WorkspaceDetail = await response.json();
        if (!canReconnect()) return;
        if (!detail.files.some((file) => file.id === fileId)) {
          block("文件已删除。");
          return;
        }
        if (role !== "viewer" && detail.workspace.role === "viewer") {
          block("编辑权限已变更，请重新打开文件。");
          return;
        }
      }
    } catch {
      // The API can go offline with the socket. Preserve updates for retry.
    } finally {
      timeout.dispose();
    }
    if (!canReconnect()) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 10_000);
  }

  function connect() {
    if (!canReconnect()) return;
    window.clearTimeout(timer);
    const url = new URL(collaborationPath(workspaceId, fileId), location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const current = new WebSocket(url, treeProtocol);
    socket = current;
    publish({ connection: "connecting" });
    current.onclose = (event) => {
      if (socket !== current) return;
      socket = null;
      clearPeers();
      inFlight = undefined;
      if (event.code === 1008) block("工作区访问权限已失效。");
      else void retryAfterClose();
    };
    current.onmessage = ({ data }) => {
      if (socket !== current) return;
      try {
        const event = collaborationEventSchema.parse(JSON.parse(data));
        if (event.type === "error") {
          if (
            event.code === "UNAVAILABLE" ||
            event.code === "RESOURCE_EXHAUSTED"
          ) {
            current.close();
          } else {
            const message = {
              FORBIDDEN: "编辑权限已失效，请复制尚未保存的内容。",
              NOT_FOUND: "文件已删除。",
              CONFLICT: "更新编号冲突，无法保存。请复制本地内容。",
              INVALID_STATE: "服务器拒绝了文档更新，请复制本地内容。",
            }[event.code];
            block(message);
          }
          return;
        }
        if (event.fileId !== fileId) throw new Error("Unexpected file");
        if ("revision" in event) onRevision(event.revision);
        if (event.type === "snapshot") {
          if (!userId || event.userId !== userId) {
            block("登录账号已变更，请重新打开工作区。");
            return;
          }
          if (role !== "viewer" && (!event.role || event.role === "viewer")) {
            block("编辑权限已变更，本机草稿未提交。请重新打开工作区。");
            return;
          }
          if (receivedSnapshot) onWorkspaceChange();
          Y.applyUpdate(doc, decode(event.update), remote);
          if (!receivedSnapshot) {
            for (const { message } of pending.values())
              Y.applyUpdate(doc, decode(message.update), remote);
          }
          receivedSnapshot = true;
          retryMs = 500;
          publish({ connection: "online", writable: role !== "viewer" });
          publishCursor();
          flush();
        } else if (state.connection !== "online") {
          throw new Error("Missing snapshot");
        } else if (event.type === "workspaceChanged") {
          onWorkspaceChange();
        } else if (event.type === "presence") {
          awareness.receive(event);
        } else if (event.type === "leave") {
          awareness.leave(event.peerId);
        } else if (event.type === "update") {
          Y.applyUpdate(doc, decode(event.update), remote);
        } else if (event.updateId === inFlight) {
          const item = pending.get(event.updateId);
          if (!item) return;
          pending.delete(event.updateId);
          writing.delete(event.updateId);
          failed.delete(event.updateId);
          // An ack can race the local write, even after the tab is closed.
          void item.stored
            .then((id) => (id === undefined ? undefined : deleteDrafts([id])))
            .catch(() => publish({ cleanupFailed: true }));
          inFlight = undefined;
          publish({ acknowledged: true });
          flush();
        }
      } catch {
        block("无法读取协作数据，请重新打开文件。");
      }
    };
  }

  function goOffline() {
    if (state.connection === "blocked") return;
    disconnect();
    publish({ connection: "offline" });
  }

  function beforeUnload(event: BeforeUnloadEvent) {
    if (pending.size && state.local !== "saved") {
      event.preventDefault();
      event.returnValue = true;
    }
  }
  awareness.on("update", cursorChanged);
  doc.on("update", localUpdate);
  window.addEventListener("beforeunload", beforeUnload);
  window.addEventListener("online", connect);
  window.addEventListener("offline", goOffline);
  if (navigator.onLine) connect();
  else goOffline();
  return () => {
    closed = true;
    controller.abort();
    disconnect();
    awareness.off("update", cursorChanged);
    doc.off("update", localUpdate);
    window.removeEventListener("beforeunload", beforeUnload);
    window.removeEventListener("online", connect);
    window.removeEventListener("offline", goOffline);
  };
}
