import { Activity, Database, RefreshCw, Server, Terminal } from "lucide-react";
import { useEffect, useState } from "react";
import {
  apiReadinessSchema,
  healthPaths,
  type ApiReadiness,
} from "@weforge/protocol";

type Status =
  { kind: "loading" | "offline" } | { kind: "checked"; value: ApiReadiness };

export function ServiceStatus() {
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [refresh, setRefresh] = useState(0);
  const pending = status.kind === "loading";
  const checks = status.kind === "checked" ? status.value.checks : undefined;
  const summary =
    status.kind === "checked"
      ? status.value.status === "ready"
        ? "所有服务就绪"
        : "部分依赖不可用"
      : pending
        ? "正在检查服务…"
        : "无法连接 API";
  useEffect(() => {
    const controller = new AbortController();
    async function check() {
      try {
        const response = await fetch(healthPaths.apiReady, {
          cache: "no-store",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(5000),
          ]),
        });
        const value = apiReadinessSchema.parse(await response.json());
        if (response.status !== (value.status === "ready" ? 200 : 503))
          throw new Error("Unexpected readiness response");
        if (!controller.signal.aborted) setStatus({ kind: "checked", value });
      } catch {
        if (!controller.signal.aborted) setStatus({ kind: "offline" });
      }
    }
    void check();
    return () => controller.abort();
  }, [refresh]);

  const services = [
    {
      label: "API",
      icon: Server,
      up: pending ? undefined : status.kind === "checked",
    },
    { label: "PostgreSQL", icon: Database, up: checks?.database },
    { label: "Runner", icon: Terminal, up: checks?.runner },
  ];
  return (
    <main className="shell status-section">
      <div className="section-heading">
        <div>
          <h1>服务状态</h1>
          <p className="subtle status-summary" role="status">
            <Activity size={15} aria-hidden="true" />
            {summary}
          </p>
        </div>
        <button
          className="icon-button"
          disabled={pending}
          title="刷新状态"
          aria-label="刷新状态"
          onClick={() => {
            setStatus({ kind: "loading" });
            setRefresh((previous) => previous + 1);
          }}
        >
          <RefreshCw size={16} aria-hidden="true" />
        </button>
      </div>
      <ul className="services" aria-label="服务">
        {services.map(({ label, icon: Icon, up }) => (
          <li key={label}>
            <span className="service-name">
              <Icon size={18} aria-hidden="true" />
              {label}
            </span>
            <span
              className="service-state"
              data-state={up === undefined ? "unknown" : up ? "up" : "down"}
            >
              {up === undefined ? "未知" : up ? "就绪" : "不可用"}
            </span>
          </li>
        ))}
      </ul>
    </main>
  );
}
