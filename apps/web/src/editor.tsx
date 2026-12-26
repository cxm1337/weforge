import { FileCode2, LockKeyhole, Users, History } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import * as Y from "yjs";
import type { WorkspaceRole } from "@weforge/protocol/workspaces";
import { createDocumentEditor } from "./document-editor";
import { openEditorSession, type EditorState } from "./editor-session";
import type { Draft } from "./drafts";
import { PeerAwareness } from "./peer-awareness";
import { FileHistory } from "./file-history";
import "./editor.css";

interface EditorProps {
  workspaceId: string;
  fileId: string;
  fileName: string;
  role: WorkspaceRole;
  active: boolean;
  userId: string;
  restored: Draft[];
  onDirtyChange?: (dirty: boolean) => void;
  onWorkspaceChange: () => void;
  onRevision: (revision: string) => void;
}

const initial: EditorState = {
  connection: "connecting",
  pending: 0,
  acknowledged: false,
  writable: false,
};
const connections = {
  connecting: "连接中",
  online: "在线",
  offline: "离线，等待重连",
  blocked: "已断开",
};

export function WorkspaceEditor({
  workspaceId,
  fileId,
  fileName,
  role,
  active,
  userId,
  restored,
  onDirtyChange,
  onWorkspaceChange,
  onRevision,
}: EditorProps) {
  const initialDrafts = useRef(restored);
  const host = useRef<HTMLDivElement>(null);
  const history = useRef<Y.UndoManager | null>(null);
  const presence = useRef<PeerAwareness | null>(null);
  const instance = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const [state, setState] = useState(initial);
  const [showHistory, setShowHistory] = useState(false);
  const [revision, setRevision] = useState(0n);
  const [peers, setPeers] = useState<string[]>([]);
  const dirtyCallback = useRef(onDirtyChange);
  dirtyCallback.current = onDirtyChange;
  const metadata = useRef({ onWorkspaceChange, onRevision });
  metadata.current = { onWorkspaceChange, onRevision };

  useEffect(() => {
    const doc = new Y.Doc();
    const awareness = new PeerAwareness(doc);
    presence.current = awareness;
    const showPeers = () => setPeers(awareness.logins);
    awareness.on("change", showPeers);
    const { editor, undo, dispose } = createDocumentEditor(
      host.current!,
      doc,
      {
        readOnly: true,
        // Monaco's pending word lookup rejects on dispose during a fast file
        // switch. Selection highlighting and syntax coloring stay enabled.
        occurrencesHighlight: "off",
        unicodeHighlight: { ambiguousCharacters: false },
        wordWrap: "bounded",
        wordWrapColumn: 120,
        ariaLabel: "文件编辑器",
      },
      awareness,
    );
    history.current = undo;
    instance.current = editor;
    let writable = false;

    const close = openEditorSession(
      workspaceId,
      fileId,
      role,
      userId,
      initialDrafts.current,
      doc,
      (next) => {
        if (writable !== next.writable) {
          writable = next.writable;
          editor.updateOptions({ readOnly: !writable });
        }
        setState(next);
        if (!next.pending) initialDrafts.current = [];
        dirtyCallback.current?.(next.pending > 0);
      },
      awareness,
      () => metadata.current.onWorkspaceChange(),
      (next) => {
        const value = BigInt(next);
        setRevision((previous) => (previous > value ? previous : value));
        metadata.current.onRevision(next);
      },
    );
    return () => {
      awareness.off("change", showPeers);
      close();
      dispose();
      doc.destroy();
      history.current = null;
      presence.current = null;
      instance.current = null;
    };
  }, [workspaceId, fileId, role, userId]);

  useEffect(() => {
    // Edits on opposite sides of a quick tab switch are distinct undo steps.
    presence.current?.setActive(active);
    history.current?.stopCapturing();
    if (active) instance.current?.layout();
  }, [active, workspaceId, fileId, role, userId]);

  useEffect(() => {
    const model = instance.current?.getModel();
    if (!model) return;
    const extension = fileName.toLowerCase().match(/\.[^.]+$/)?.[0];
    const language = monaco.languages
      .getLanguages()
      .find(
        (language) => extension && language.extensions?.includes(extension),
      );
    monaco.editor.setModelLanguage(model, language?.id ?? "plaintext");
    instance.current?.updateOptions({ ariaLabel: `编辑 ${fileName}` });
  }, [workspaceId, fileId, fileName, role, userId]);

  const saveText = state.pending
    ? `未保存 · ${state.pending} 项更改`
    : state.acknowledged
      ? "已保存"
      : state.connection === "online"
        ? "已同步"
        : "";
  return (
    <section
      hidden={!active}
      className="workspace-editor"
      aria-label="文件编辑器"
    >
      <div className="editor-heading">
        <div className="editor-filename">
          <FileCode2 aria-hidden="true" size={16} />
          <span title={fileName}>{fileName}</span>
        </div>
        {peers.length > 0 && (
          <span className="editor-peers" title={peers.join("、")}>
            <Users size={14} aria-hidden="true" />
            <span>
              {peers.slice(0, 2).join("、")}
              {peers.length > 2 && " 等 " + peers.length + " 人"} 在线
            </span>
          </span>
        )}
        {role === "viewer" && (
          <span className="editor-mode">
            <LockKeyhole aria-hidden="true" size={13} />
            只读
          </span>
        )}
        <button
          type="button"
          className="icon-button history-trigger"
          title="版本历史"
          aria-label="版本历史"
          onClick={() => setShowHistory(true)}
        >
          <History size={17} aria-hidden="true" />
        </button>
      </div>
      {active && showHistory && (
        <FileHistory
          workspaceId={workspaceId}
          fileId={fileId}
          userId={userId}
          fileName={fileName}
          revision={revision.toString()}
          editable={role !== "viewer"}
          synced={state.connection === "online" && state.pending === 0}
          onClose={() => setShowHistory(false)}
        />
      )}
      <div className="editor-host" ref={host} />
      <div className="editor-statusbar" role="status" aria-live="polite">
        <span className="editor-connection" data-state={state.connection}>
          {connections[state.connection]}
        </span>
        {saveText && <span data-unsaved={state.pending > 0}>{saveText}</span>}
        {state.local && (
          <span className={state.local === "failed" ? "editor-message" : ""}>
            {state.local === "saved"
              ? "草稿已存本机"
              : state.local === "failed"
                ? "本机保存失败，请保留页面"
                : "正在保存到本机…"}
          </span>
        )}
        {state.discard && (
          <button
            className="button"
            type="button"
            onClick={() => {
              if (
                window.confirm(
                  "请先复制需要保留的内容。确定放弃此文件未提交的本机草稿吗？此操作无法撤销。",
                )
              )
                void state.discard?.();
            }}
          >
            放弃本机草稿
          </button>
        )}
        {state.cleanupFailed && (
          <span className="editor-message">本机草稿清理失败</span>
        )}
        {state.message && (
          <span className="editor-message">{state.message}</span>
        )}
      </div>
    </section>
  );
}
