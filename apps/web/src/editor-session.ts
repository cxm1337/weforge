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
import { requestTimeout } from "./request-timeout";

export type EditorState = {
  connection: "connecting" | "online" | "offline" | "blocked";
  pending: number;
  acknowledged: boolean;
  writable: boolean;
  message?: string;
};

const remote = Symbol("server");
type PendingUpdate = { message: ClientUpdate; bytes: number };
const drafts = new Map<string, Map<string, PendingUpdate>>();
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
  login: string | undefined,
  doc: Y.Doc,
  onState: (state: EditorState) => void,
  awareness: PeerAwareness,
  onWorkspaceChange: () => void,
  onRevision: (revision: string) => void,
) {
  const key = JSON.stringify([login, workspaceId, fileId]);
  const pending =
    (login && drafts.get(key)) || new Map<string, PendingUpdate>();
  drafts.delete(key);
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
    state = { ...state, ...change, pending: pending.size };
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
    publish({ connection: "blocked", writable: false, message });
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
    pending.set(updateId, {
      bytes: bytes.length,
      message: { version: 1, type: "update", updateId, update: encode(bytes) },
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
        } else if (
          event.updateId === inFlight &&
          pending.delete(event.updateId)
        ) {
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
    if (pending.size) {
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
    if (login && pending.size) drafts.set(key, pending);
  };
}
