import { Ellipsis, FileCode2, Folder, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import {
  filePathSchema,
  workspacesPath,
  type WorkspaceFile,
} from "@weforge/protocol/workspaces";
import { Dialog } from "./dialog";
import { errorMessage, request } from "./workspace-api";
import "./file-tree.css";

type Directory = {
  folders: Map<string, Directory>;
  files: WorkspaceFile[];
};

function directory(): Directory {
  return { folders: new Map(), files: [] };
}

export function FileList({
  files,
  activeId,
  filtering,
  href,
  onSelect,
  onManage,
}: {
  files: WorkspaceFile[];
  activeId?: string;
  filtering: boolean;
  href: (id: string) => string;
  onSelect: (id: string) => void;
  onManage?: (file: WorkspaceFile) => void;
}) {
  const root = directory();
  for (const file of files) {
    let node = root;
    if (!filtering) {
      for (const folder of file.name.split("/").slice(0, -1)) {
        let next = node.folders.get(folder);
        if (!next) {
          next = directory();
          node.folders.set(folder, next);
        }
        node = next;
      }
    }
    node.files.push(file);
  }
  function render(
    node: Directory,
    prefix: string,
    depth: number,
  ): React.ReactNode {
    // Keep deeply nested names reachable on narrow sidebars.
    const paddingInlineStart = Math.min(depth, 4) * 9;
    return (
      <>
        {[...node.folders].map(([folder, child]) => (
          <details key={folder} open className="file-directory">
            <summary title={prefix + folder} style={{ paddingInlineStart }}>
              <Folder size={14} aria-hidden="true" />
              <span>{folder}</span>
            </summary>
            {render(child, prefix + folder + "/", depth + 1)}
          </details>
        ))}
        {node.files.map((file) => (
          <div
            className="file-entry"
            key={file.id}
            style={{ paddingInlineStart }}
          >
            <a
              href={href(file.id)}
              onClick={(event) => {
                if (
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                event.preventDefault();
                onSelect(file.id);
              }}
              title={file.name}
              aria-label={file.name}
              aria-current={file.id === activeId ? "page" : undefined}
            >
              <FileCode2 size={16} aria-hidden="true" />
              <span>{file.name.slice(prefix.length)}</span>
            </a>
            {onManage && (
              <button
                type="button"
                className="icon-button file-actions"
                title="重命名、移动或删除"
                aria-label={"管理文件 " + file.name}
                onClick={() => onManage(file)}
              >
                <Ellipsis size={16} aria-hidden="true" />
              </button>
            )}
          </div>
        ))}
      </>
    );
  }
  return (
    <nav aria-label="文件列表" className="file-links" id="workspace-file-list">
      {filtering && files.length === 0 ? (
        <p className="file-filter-empty" role="status">
          没有匹配的文件
        </p>
      ) : (
        render(root, "", 0)
      )}
    </nav>
  );
}

export const invalidPath =
  "请输入有效的相对路径，各段不能有首尾空格，也不能是 . 或 ..。";

export function FileDialog({
  workspaceId,
  file,
  dirty,
  onChanged,
  onClose,
}: {
  workspaceId: string;
  file: WorkspaceFile;
  dirty: boolean;
  onChanged: (replacement: WorkspaceFile | null) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(file.name);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || (deleting && dirty)) return;
    if (!deleting && !filePathSchema.safeParse(name).success) {
      setError(invalidPath);
      return;
    }
    setBusy(true);
    setError("");
    const base = workspacesPath + "/" + workspaceId + "/files/" + file.id;
    const { pathVersion, revision } = file;
    try {
      if (deleting) {
        await request(base + "/delete", { pathVersion, revision });
        onChanged(null);
      } else {
        const result = await request<{ file: WorkspaceFile }>(base + "/move", {
          name,
          pathVersion,
        });
        onChanged(result.file);
      }
      onClose();
    } catch (reason) {
      setError(errorMessage(reason, "file"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={deleting ? "删除文件" : "重命名或移动"}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form onSubmit={submit}>
        {deleting ? (
          <p className="file-warning">
            确认删除「{file.name}
            」？所有成员将无法再打开此文件。此操作不能在页面中撤销。
          </p>
        ) : (
          <>
            <label className="field">
              文件路径
              <input
                required
                autoFocus
                value={name}
                maxLength={512}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <p className="field-hint">
              例如 src/index.ts。移动后，原来的文件链接仍然有效。
            </p>
          </>
        )}
        {dirty && (
          <p className="field-hint" role="status">
            当前文件有未保存的内容，保存后才能删除。
          </p>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions file-form-actions">
          {!deleting && (
            <button
              className="button quiet file-delete"
              type="button"
              disabled={busy || dirty}
              onClick={() => {
                setDeleting(true);
                setError("");
              }}
            >
              <Trash2 size={15} aria-hidden="true" />
              删除…
            </button>
          )}
          <button
            type="button"
            className="button"
            onClick={onClose}
            disabled={busy}
          >
            取消
          </button>
          <button
            type="submit"
            className={
              deleting ? "button file-confirm-delete" : "button primary"
            }
            disabled={busy || (deleting ? dirty : name === file.name)}
          >
            {busy ? "正在处理…" : deleting ? "确认删除" : "保存"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
