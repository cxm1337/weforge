import {
  ChevronUp,
  ExternalLink,
  Play,
  RefreshCw,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type {
  PreviewGrant,
  RuntimeConflict,
  RuntimeStatus,
} from "@weforge/protocol/runtime";
import { workspacesPath } from "@weforge/protocol/workspaces";
import { Dialog } from "./dialog";
import { requestTimeout } from "./request-timeout";
import "./runtime.css";

const RuntimeTerminal = lazy(() => import("./runtime-terminal"));
const runnerGuide =
  "https://github.com/weteam-dev/weforge/blob/main/docs/decisions/0005-runner.md";
const states = {
  disabled: "未启用",
  stopped: "已停止",
  starting: "启动中",
  running: "运行中",
  stopping: "停止中",
  failed: "运行失败",
  unavailable: "暂不可用",
};
type RuntimeProps = {
  workspaceId: string;
  editable: boolean;
  dirty: boolean;
  onFilesChanged: () => void;
};
type Action = "check" | "start" | "stop" | "preview";

// Use a form in the newly opened tab. Its initial about:blank document inherits
// the app origin. No ticket is placed in a URL or shared with the project.
function showPreview(tab: Window, workspaceId: string, grant: PreviewGrant) {
  if (tab.closed) return;
  const url = new URL(grant.url);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "w-" + workspaceId.toLowerCase() + ".localhost" ||
    url.pathname !== "/_weforge/preview" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    !grant.ticket
  )
    throw new Error("Invalid preview response");
  const form = tab.document.createElement("form");
  form.method = "post";
  form.action = url.href;
  const ticket = tab.document.createElement("input");
  ticket.type = "hidden";
  ticket.name = "ticket";
  ticket.value = grant.ticket;
  form.append(ticket);
  tab.document.body.append(form);
  form.submit();
}

function ConflictDialog({
  conflict,
  dirty,
  onCancel,
  onConfirm,
}: {
  conflict: RuntimeConflict;
  dirty: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      title="运行目录有改动"
      onClose={onCancel}
      className="runtime-conflict"
    >
      <p>
        仅在终端修改的文件会导入编辑器。两边都改过或同名的新文件会保留终端副本。终端删除的文件会从协作版本还原。
      </p>
      <ul>
        {conflict.files.map(({ name, deleted, untracked }, index) => (
          <li key={index}>
            <span>{name}</span>
            <strong>
              {deleted ? "已删除" : untracked ? "新文件" : "已修改"}
            </strong>
          </li>
        ))}
      </ul>
      {dirty && (
        <p className="field-hint">当前文件尚未保存，保存后才能继续。</p>
      )}
      <div className="form-actions">
        <button className="button" onClick={onCancel}>
          取消
        </button>
        <button className="button primary" disabled={dirty} onClick={onConfirm}>
          保留改动并同步
        </button>
      </div>
    </Dialog>
  );
}

export function RuntimePanel({
  demo,
  ...props
}: RuntimeProps & { demo: boolean }) {
  if (demo)
    return (
      <div className="runtime-demo">
        <span>本地体验仅开放协作编辑</span>
        <a href={runnerGuide} target="_blank" rel="noopener noreferrer">
          如何运行项目 <ExternalLink size={12} aria-hidden="true" />
        </a>
      </div>
    );
  return <RuntimeControls {...props} />;
}

function RuntimeControls({
  workspaceId,
  editable,
  dirty,
  onFilesChanged,
}: RuntimeProps) {
  const endpoint = workspacesPath + "/" + workspaceId + "/runtime";
  const [status, setStatus] = useState<RuntimeStatus>();
  const [pending, setPending] = useState<Action>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflict, setConflict] = useState<RuntimeConflict>();
  const [terminal, setTerminal] = useState<"closed" | "open" | "collapsed">(
    "closed",
  );
  const request = useRef<AbortController | null>(null);
  const running = status?.state === "running";
  const transition =
    status?.state === "starting" || status?.state === "stopping";
  const expanded = editable && terminal === "open";

  async function perform(action: Action, accept?: string) {
    if (request.current || (action === "start" && dirty)) return;
    if (
      action === "stop" &&
      !window.confirm(
        "停止环境将结束此工作区的所有终端和运行进程。已保存的文件会保留。确定停止吗？",
      )
    )
      return;
    // Reserve the browsing context before awaiting the grant. Keep the current
    // page and shell open even if the browser blocks the pop-up.
    const tab =
      action === "preview" ? window.open("about:blank", "_blank") : null;
    if (action === "preview" && !tab) {
      setError("浏览器拦截了预览页。请允许本站打开新标签页后重试。");
      return;
    }
    if (tab) {
      tab.opener = null;
      tab.document.title = "正在打开预览";
      tab.document.body.textContent = "正在准备工作区预览…";
    }
    const controller = new AbortController();
    request.current = controller;
    setPending(action);
    setError("");
    if (action !== "check") setNotice("");
    setConflict(undefined);
    const timeout = requestTimeout(
      action === "check" ? 10_000 : 90_000,
      controller.signal,
    );
    try {
      const response = await fetch(endpoint, {
        cache: "no-store",
        redirect: "error",
        signal: timeout.signal,
        ...(action === "check"
          ? {}
          : {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action,
                requestId: crypto.randomUUID(),
                accept,
              }),
            }),
      });
      const payload = await response.json();
      if (controller.signal.aborted) {
        tab?.close();
        return;
      }
      if (!response.ok) {
        tab?.close();
        if (
          response.status === 409 &&
          action === "start" &&
          payload?.code === "CONFLICT" &&
          typeof payload.digest === "string" &&
          Array.isArray(payload.files)
        ) {
          setConflict(payload);
          return;
        }
        const denied = [401, 403, 404].includes(response.status);
        if (denied) setTerminal("closed");
        if (action === "check" || denied)
          setStatus({ state: "unavailable", preview: false });
        setError(
          payload?.message ||
            payload?.reason ||
            (denied
              ? "权限已变更，请刷新工作区。"
              : "运行服务暂不可用，请稍后刷新。"),
        );
        return;
      }
      if (tab) {
        showPreview(tab, workspaceId, payload);
        return;
      }
      const result: RuntimeStatus = payload;
      if (!Object.hasOwn(states, result.state))
        throw new Error("Invalid runtime state");
      setStatus(result);
      if (["disabled", "stopped", "failed"].includes(result.state))
        setTerminal("closed");
      if (action === "start") {
        const details = [
          ["已导入", result.imported],
          ["终端副本", result.copies],
          ["已还原", result.restored],
        ] as const;
        const messages = details.flatMap(([label, files]) =>
          files?.length ? [label + " " + files.join("、")] : [],
        );
        if (messages.length) {
          onFilesChanged();
          setNotice(messages.join("。"));
        } else if (result.state === "running")
          setNotice("同步完成。后续修改需再次同步。");
      }
    } catch {
      tab?.close();
      if (controller.signal.aborted) return;
      if (action === "check")
        setStatus({ state: "unavailable", preview: false });
      setError(
        action === "preview"
          ? "无法打开预览，请确认项目已在 3000 端口启动。"
          : "未能确认运行状态，请刷新后重试。",
      );
    } finally {
      timeout.dispose();
      if (request.current === controller) {
        request.current = null;
        setPending(undefined);
      }
    }
  }
  useEffect(() => {
    void perform("check");
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [endpoint]);
  useEffect(() => {
    if (!transition || pending || conflict) return;
    const timer = window.setTimeout(() => void perform("check"), 2000);
    return () => window.clearTimeout(timer);
  }, [transition, status, pending, conflict]);
  useEffect(() => {
    if (!editable) {
      setTerminal("closed");
      setConflict(undefined);
    }
  }, [editable]);

  const canStart =
    status && ["stopped", "running", "failed"].includes(status.state);
  const busy = !!pending || transition;
  return (
    <section
      className="runtime-panel"
      aria-label="运行环境"
      data-expanded={expanded}
    >
      <div className="runtime-bar">
        <div className="runtime-state" data-state={status?.state}>
          <span role="status">
            {status ? "环境" + states[status.state] : "检查运行环境…"}
          </span>
          <button
            type="button"
            className="icon-button"
            disabled={!!pending}
            aria-label="刷新运行状态"
            title="刷新运行状态"
            onClick={() => void perform("check")}
          >
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        </div>
        {status?.state === "disabled" && (
          <a
            className="runner-guide"
            href={runnerGuide}
            target="_blank"
            rel="noopener noreferrer"
          >
            启用说明
          </a>
        )}
        <div className="runtime-actions">
          {editable && canStart && (
            <button
              type="button"
              className={running ? "button" : "button primary"}
              disabled={busy || dirty}
              onClick={() => void perform("start")}
            >
              {running ? (
                <RefreshCw size={14} aria-hidden="true" />
              ) : (
                <Play size={14} aria-hidden="true" />
              )}
              {pending === "start"
                ? running
                  ? "同步中…"
                  : "启动中…"
                : running
                  ? "同步文件"
                  : "启动环境"}
            </button>
          )}
          {editable && (running || terminal !== "closed") && (
            <button
              type="button"
              className="button"
              aria-expanded={expanded}
              onClick={() => setTerminal(expanded ? "collapsed" : "open")}
            >
              {expanded ? (
                <ChevronUp size={15} aria-hidden="true" />
              ) : (
                <Terminal size={15} aria-hidden="true" />
              )}
              {expanded
                ? "收起终端"
                : terminal === "collapsed"
                  ? "展开终端"
                  : "打开终端"}
            </button>
          )}
          {running && status?.preview && (
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => void perform("preview")}
            >
              <ExternalLink size={14} aria-hidden="true" />
              {pending === "preview" ? "打开中…" : "打开预览"}
            </button>
          )}
          {editable && (running || status?.state === "failed") && (
            <button
              type="button"
              className="button runtime-stop"
              disabled={busy}
              onClick={() => void perform("stop")}
            >
              <Square size={12} aria-hidden="true" />
              {pending === "stop" ? "停止中…" : "停止环境"}
            </button>
          )}
        </div>
      </div>
      {status?.reason && !error && (
        <p className="runtime-hint">{status.reason}</p>
      )}
      {error && (
        <p className="runtime-hint error" role="alert">
          {error}
        </p>
      )}
      {editable && canStart && dirty && (
        <p className="runtime-hint">当前文件尚未保存，保存后才能启动或同步。</p>
      )}
      {notice && (
        <div className="runtime-note" role="status">
          <span>{notice}</span>
          <button
            className="icon-button"
            aria-label="关闭同步提示"
            onClick={() => setNotice("")}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {running && editable && !status?.reason && !error && !dirty && (
        <p className="runtime-hint">
          在终端启动项目并监听
          0.0.0.0:3000。修改代码后同步文件，再重启项目进程。
        </p>
      )}
      {editable && terminal !== "closed" && (
        <Suspense fallback={<p className="runtime-hint">正在加载终端…</p>}>
          <RuntimeTerminal
            endpoint={endpoint}
            expanded={expanded}
            onClose={() => setTerminal("closed")}
          />
        </Suspense>
      )}
      {editable && conflict && (
        <ConflictDialog
          conflict={conflict}
          dirty={dirty}
          onCancel={() => setConflict(undefined)}
          onConfirm={() => void perform("start", conflict.digest)}
        />
      )}
    </section>
  );
}
