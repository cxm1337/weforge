import { Activity, Database, RefreshCw, Server, Terminal } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  apiReadinessSchema,
  healthPaths,
  type ApiReadiness,
} from "@weforge/protocol";

type Status =
  | { kind: "loading" }
  | { kind: "offline"; checkedAt: Date }
  | { kind: "checked"; value: ApiReadiness; checkedAt: Date };

function formatLocalTime(date: Date) {
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

export function ServiceStatus({ demo = false }: { demo?: boolean }) {
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [refresh, setRefresh] = useState(0);
  const pending = status.kind === "loading";
  const checks = status.kind === "checked" ? status.value.checks : undefined;
  const summary =
    status.kind === "checked"
      ? demo && checks?.database
        ? "本地体验就绪"
        : status.value.status === "ready"
          ? "所有服务就绪"
          : "部分依赖不可用"
      : pending
        ? "检查中…"
        : "无法连接 API";
  const recheck = useCallback(() => {
    setStatus({ kind: "loading" });
    setRefresh((previous) => previous + 1);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 5000);
    async function check() {
      try {
        const response = await fetch(healthPaths.apiReady, {
          cache: "no-store",
          signal: controller.signal,
        });
        const value = apiReadinessSchema.parse(await response.json());
        if (response.status !== (value.status === "ready" ? 200 : 503))
          throw new Error("Unexpected readiness response");
        if (!controller.signal.aborted)
          setStatus({ kind: "checked", value, checkedAt: new Date() });
      } catch {
        if (!controller.signal.aborted || timedOut)
          setStatus({ kind: "offline", checkedAt: new Date() });
      } finally {
        window.clearTimeout(timer);
      }
    }
    void check();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [refresh]);
  useEffect(() => {
    function onVisibilityChange() {
      if (document.visibilityState === "visible") recheck();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [recheck]);

  const services = [
    {
      label: "API",
      icon: Server,
      up: pending ? undefined : status.kind === "checked",
    },
    { label: "PostgreSQL", icon: Database, up: checks?.database },
    {
      label: "Runner",
      icon: Terminal,
      up: demo ? undefined : checks?.runner,
      disabled: demo,
    },
  ];
  return (
    <main className="shell status-section">
      <div className="section-heading">
        <div>
          <h1>服务状态</h1>
          <p className="subtle status-summary" role="status">
            <Activity size={15} aria-hidden="true" />
            <span>{summary}</span>
            {status.kind !== "loading" && (
              <span className="status-checked-at">
                检查于{" "}
                <time dateTime={status.checkedAt.toISOString()}>
                  {formatLocalTime(status.checkedAt)}
                </time>
              </span>
            )}
          </p>
        </div>
        <button
          className="icon-button"
          disabled={pending}
          title="刷新状态"
          aria-label="刷新状态"
          onClick={recheck}
        >
          <RefreshCw size={16} aria-hidden="true" />
        </button>
      </div>
      {demo && (
        <p className="field-hint">
          本地体验只启动编辑和保存服务。Runner 未启用，不影响协作。
        </p>
      )}
      <ul className="services" aria-label="服务">
        {services.map(({ label, icon: Icon, up, disabled }) => (
          <li key={label}>
            <span className="service-name">
              <Icon size={18} aria-hidden="true" />
              {label}
            </span>
            <span
              className="service-state"
              data-state={up === undefined ? "unknown" : up ? "up" : "down"}
            >
              {disabled
                ? "未启用"
                : up === undefined
                  ? "未知"
                  : up
                    ? "就绪"
                    : "不可用"}
            </span>
          </li>
        ))}
      </ul>
    </main>
  );
}
