import { FileCode2, LockKeyhole } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import * as Y from "yjs";
import type { WorkspaceRole } from "@weforge/protocol/workspaces";
import { createDocumentEditor } from "./document-editor";
import { openEditorSession, type EditorState } from "./editor-session";
import "./editor.css";

interface EditorProps {
  workspaceId: string;
  fileId: string;
  fileName: string;
  role: WorkspaceRole;
  login?: string;
  onDirtyChange?: (dirty: boolean) => void;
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
  login,
  onDirtyChange,
}: EditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const [state, setState] = useState(initial);
  const dirtyCallback = useRef(onDirtyChange);
  dirtyCallback.current = onDirtyChange;

  useEffect(() => {
    const doc = new Y.Doc();
    const { editor, dispose } = createDocumentEditor(host.current!, doc, {
      readOnly: true,
      ariaLabel: "文件编辑器",
    });
    instance.current = editor;
    let writable = false;

    const close = openEditorSession(
      workspaceId,
      fileId,
      role,
      login,
      doc,
      (next) => {
        if (writable !== next.writable) {
          writable = next.writable;
          editor.updateOptions({ readOnly: !writable });
        }
        setState(next);
        dirtyCallback.current?.(next.pending > 0);
      },
    );
    return () => {
      close();
      dirtyCallback.current?.(false);
      dispose();
      doc.destroy();
      instance.current = null;
    };
  }, [workspaceId, fileId, role, login]);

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
  }, [workspaceId, fileId, fileName, role, login]);

  const saveText = state.pending
    ? `未保存 · ${state.pending} 项更改`
    : state.acknowledged
      ? "已保存"
      : state.connection === "online"
        ? "已同步"
        : "";
  return (
    <section className="workspace-editor" aria-label="文件编辑器">
      <div className="editor-heading">
        <div className="editor-filename">
          <FileCode2 aria-hidden="true" size={16} />
          <span title={fileName}>{fileName}</span>
        </div>
        {role === "viewer" && (
          <span className="editor-mode">
            <LockKeyhole aria-hidden="true" size={13} />
            只读
          </span>
        )}
      </div>
      <div className="editor-host" ref={host} />
      <div className="editor-statusbar" role="status" aria-live="polite">
        <span className="editor-connection" data-state={state.connection}>
          {connections[state.connection]}
        </span>
        {saveText && <span data-unsaved={state.pending > 0}>{saveText}</span>}
        {state.message && (
          <span className="editor-message">{state.message}</span>
        )}
      </div>
    </section>
  );
}
