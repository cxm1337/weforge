import { Activity } from "lucide-react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Account,
  consumeLoginMessage,
  restoreWorkspace,
  useSession,
} from "./account";
import { Login } from "./login";
import { Brand } from "./brand";
import { ServiceStatus } from "./status";
import { Welcome } from "./welcome";
import { Dashboard, WorkspacePage } from "./workspace";
import "./style.css";

const loginMessage = consumeLoginMessage();

function App() {
  const { session, setSession, retry, initialCheck } = useSession();
  const [dirty, setDirty] = useState(false);
  const workspace = /^\/workspaces\/([\da-f-]+)\/?$/i.exec(location.pathname);
  const path = location.pathname.replace(/\/$/, "") || "/";
  const dashboard = path === "/" || path === "/workspaces";
  const status = path === "/status";
  const login = path === "/login";
  // Keep the guide open on retries, but don't flash it when opening a file.
  const welcome =
    path === "/welcome" ||
    ((dashboard || !!workspace) &&
      session.kind !== "signedIn" &&
      (path === "/" || !initialCheck));

  useEffect(() => {
    if (session.kind === "signedIn") restoreWorkspace();
  }, [session.kind]);

  useEffect(() => {
    if (login) {
      document.title = "登录 · WeForge";
    } else if (welcome) {
      document.title = workspace
        ? "加入共享工作区 · WeForge"
        : "WeForge · 实时协作开发平台";
    } else if (status) {
      document.title = "服务状态 · WeForge";
    } else if (!workspace) {
      document.title = dashboard
        ? "我的工作区 · WeForge"
        : "页面不存在 · WeForge";
    }
  }, [welcome, dashboard, status, login, workspace?.[1]]);

  useEffect(() => {
    // A page restored after a logout in this tab must check its session again.
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  if (login) return <Login session={session} retry={retry} />;

  if (welcome) {
    return (
      <Welcome
        session={session}
        invited={!!workspace}
        retry={retry}
        loginMessage={loginMessage}
      />
    );
  }

  return (
    <>
      <header className="topbar">
        <div className="topbar-content">
          <Brand />
          <nav aria-label="主导航" className="navigation">
            <a
              href="/workspaces"
              aria-current={dashboard || workspace ? "page" : undefined}
            >
              工作区
            </a>
            <a href="/welcome">使用指南</a>
            <a href="/status" aria-current={status ? "page" : undefined}>
              <Activity size={15} aria-hidden="true" />
              服务状态
            </a>
          </nav>
          <Account
            session={session}
            dirty={dirty}
            onLogout={() => {
              setDirty(false);
              setSession({
                kind: "signedOut",
                demo: "demo" in session && session.demo,
              });
            }}
          />
        </div>
      </header>
      {status ? (
        <ServiceStatus demo={"demo" in session && !!session.demo} />
      ) : !workspace && !dashboard ? (
        <main className="shell">
          <h1>页面不存在</h1>
          <p>
            <a href="/">返回工作区</a>
          </p>
        </main>
      ) : session.kind === "signedIn" ? (
        workspace ? (
          <WorkspacePage
            workspaceId={workspace[1]}
            login={session.login}
            demo={session.demo}
            onDirtyChange={setDirty}
          />
        ) : (
          <Dashboard login={session.login} demo={session.demo} />
        )
      ) : null}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
