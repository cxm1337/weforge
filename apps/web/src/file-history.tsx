import {
  ArrowRight,
  BookmarkPlus,
  Clock3,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import { useEffect, useRef, useState } from "react";
import {
  workspacesPath,
  type VersionList,
  type VersionComparison,
  type HistoryCommand,
} from "@weforge/protocol/workspaces";
import { Dialog } from "./dialog";
import { ApiError, errorMessage, request, useResource } from "./workspace-api";
import "./file-history.css";

type Props = {
  workspaceId: string;
  fileId: string;
  userId: string;
  fileName: string;
  revision: string;
  editable: boolean;
  synced: boolean;
  onClose: () => void;
};

function failure(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 409)
      return "文件已有新修改或此版本已保存。请刷新历史后再操作。";
    if (error.status === 413) return "文件超过 1 MiB，无法保存或比较当前版本。";
    if (error.status === 404) return "版本已不存在或文件不可访问，请刷新历史。";
  }
  return errorMessage(error);
}

function Diff({
  value,
  fileName,
}: {
  value: VersionComparison;
  fileName: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const identical = value.original === value.modified;
  useEffect(() => {
    if (!host.current || identical) return;
    const extension = fileName.toLowerCase().match(/\.[^.]+$/)?.[0];
    const language =
      monaco.languages
        .getLanguages()
        .find((item) => extension && item.extensions?.includes(extension))
        ?.id ?? "plaintext";
    const original = monaco.editor.createModel(value.original, language);
    const modified = monaco.editor.createModel(value.modified, language);
    const editor = monaco.editor.createDiffEditor(host.current, {
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      renderSideBySide: true,
      useInlineViewWhenSpaceIsLimited: true,
      renderSideBySideInlineBreakpoint: 650,
      ignoreTrimWhitespace: false,
      renderMarginRevertIcon: false,
      renderGutterMenu: false,
      occurrencesHighlight: "off",
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      fontSize: 13,
      lineNumbersMinChars: 3,
      wordWrap: "on",
      originalAriaLabel: "所选历史版本",
      modifiedAriaLabel: "比较目标",
    });
    editor.setModel({ original, modified });
    return () => {
      editor.setModel(null);
      editor.dispose();
      // Monaco releases its previous diff view model on the next task.
      // Keep both text models alive until pending worker requests are cancelled.
      setTimeout(() => {
        original.dispose();
        modified.dispose();
      }, 0);
    };
  }, [value, fileName, identical]);
  return identical ? (
    <div className="history-empty">两个版本内容相同</div>
  ) : (
    <div className="history-diff" aria-label="代码差异" ref={host} />
  );
}

function Comparison({
  path,
  fileName,
  current,
  restore,
  canRestore,
}: {
  path: string;
  fileName: string;
  current: string;
  restore: () => void;
  canRestore: boolean;
}) {
  const { data, error } = useResource<VersionComparison>(path);
  if (error)
    return (
      <p role="alert" className="error">
        {failure(error)}
      </p>
    );
  if (!data)
    return (
      <p className="history-empty" role="status">
        正在比较…
      </p>
    );
  const changed = data.currentRevision !== current;
  return (
    <>
      <Diff value={data} fileName={fileName} />
      {canRestore && data.original !== data.modified && (
        <div className="history-bottom">
          <span>
            {changed
              ? "文件已更新，请刷新历史。"
              : "还原前会自动备份当前内容。"}
          </span>
          <button
            type="button"
            disabled={changed}
            className="button"
            onClick={restore}
          >
            <RotateCcw size={14} />
            还原此版本
          </button>
        </div>
      )}
    </>
  );
}

export function FileHistory({
  workspaceId,
  fileId,
  userId,
  fileName,
  revision,
  editable,
  synced,
  onClose,
}: Props) {
  const endpoint =
    workspacesPath + "/" + workspaceId + "/files/" + fileId + "/history";
  const { data, error, refresh } = useResource<VersionList>(endpoint);
  const [refreshId, setRefreshId] = useState(0);
  const [label, setLabel] = useState("");
  const [selected, setSelected] = useState("");
  const [against, setAgainst] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const versions = data?.versions ?? [];
  const current = data?.currentRevision;
  const source =
    versions.find((item) => item.revision === selected) ?? versions[0];
  const other = versions.find(
    (item) => item.revision === against && item !== source,
  );
  const stale = !!data && revision !== current;
  const canWrite = editable && synced && !busy && !!data && !stale && !error;
  const named = versions.some(
    (item) => item.revision === current && item.kind !== "auto",
  );
  const diffPath =
    endpoint +
    "?revision=" +
    source?.revision +
    (other ? "&against=" + other.revision : "");
  function reload() {
    setRefreshId((id) => id + 1);
    setProblem("");
    setNotice("");
    refresh();
  }
  async function submit(command: HistoryCommand) {
    if (!canWrite) return;
    if (
      command.action === "restore" &&
      !window.confirm(
        "将「" +
          fileName +
          "」还原到 r" +
          command.revision +
          "？当前内容会保留在历史中，所有协作者都将收到变更。",
      )
    )
      return;
    setBusy(true);
    setProblem("");
    setNotice("");
    try {
      await request(endpoint, command);
      if (command.action === "restore") {
        onClose();
      } else {
        setLabel("");
        setSelected(command.expectedRevision);
        setAgainst("");
        setNotice("版本已保存");
        refresh();
      }
    } catch (e) {
      setProblem(failure(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="版本历史"
      className="history-dialog"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="history-file">
        <strong title={fileName}>{fileName}</strong>
        <span>当前 r{revision}</span>
        <button
          type="button"
          className="icon-button"
          aria-label="刷新历史"
          title="刷新历史"
          disabled={busy}
          onClick={reload}
        >
          <RefreshCw size={15} />
        </button>
      </div>
      {editable && (
        <form
          className="history-save"
          onSubmit={(event) => {
            event.preventDefault();
            if (current && label.trim() && !named)
              void submit({
                action: "save",
                userId,
                expectedRevision: current,
                label: label.trim(),
              });
          }}
        >
          <label className="field">
            <input
              aria-label="版本名称"
              placeholder={
                named
                  ? "当前版本已记录，修改后可再保存"
                  : "版本名称，例如：调整登录流程前"
              }
              maxLength={80}
              value={label}
              disabled={busy || named}
              onChange={(event) => setLabel(event.target.value)}
            />
          </label>
          <button
            type="submit"
            className="button primary"
            disabled={!canWrite || named || !label.trim()}
          >
            <BookmarkPlus size={15} />
            保存版本
          </button>
        </form>
      )}
      {problem || error ? (
        <p role="alert" className="error">
          {problem || failure(error)}
        </p>
      ) : (
        <p className="field-hint" role="status">
          {!synced
            ? "请等待联网并保存所有修改。"
            : stale
              ? "文件有新修改，请刷新历史后重新比较。"
              : notice || "每个文件保留最近 50 个版本，单版上限 1 MiB。"}
        </p>
      )}
      {data &&
        (source ? (
          <div className="history-grid">
            <div className="history-list" role="group" aria-label="历史版本">
              {versions.map((item) => (
                <button
                  type="button"
                  key={item.revision}
                  aria-pressed={item === source}
                  disabled={busy}
                  onClick={() => {
                    setSelected(item.revision);
                    setAgainst("");
                    setNotice("");
                    setProblem("");
                  }}
                >
                  <span>
                    <b>r{item.revision}</b> {item.label}
                  </span>
                  <small>
                    {item.creator ?? "系统"} ·{" "}
                    {new Date(item.createdAt).toLocaleString("zh-CN", {
                      month: "numeric",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </small>
                </button>
              ))}
            </div>
            <div className="history-view">
              <div className="history-compare">
                <span>r{source.revision}</span>
                <ArrowRight size={15} />
                <select
                  aria-label="比较目标版本"
                  disabled={busy}
                  value={other?.revision ?? ""}
                  onChange={(event) => setAgainst(event.target.value)}
                >
                  <option value="">当前已保存内容 · r{current}</option>
                  {versions
                    .filter((v) => v !== source)
                    .map((v) => (
                      <option value={v.revision} key={v.revision}>
                        r{v.revision} · {v.label}
                      </option>
                    ))}
                </select>
              </div>
              <Comparison
                key={diffPath + ":" + current + ":" + refreshId}
                path={diffPath}
                fileName={fileName}
                current={data.currentRevision}
                canRestore={!!canWrite && !other}
                restore={() =>
                  void submit({
                    action: "restore",
                    userId,
                    expectedRevision: data.currentRevision,
                    revision: source.revision,
                  })
                }
              />
            </div>
          </div>
        ) : (
          <div className="history-empty">
            <Clock3 size={26} />
            <strong>还没有历史版本</strong>
            <span>每 128 次协作更新会自动记录一个版本。</span>
          </div>
        ))}
      {!data && !error && <p role="status">正在加载历史…</p>}
    </Dialog>
  );
}
