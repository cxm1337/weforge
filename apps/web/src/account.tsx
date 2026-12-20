import { Github, LogOut, UserRound } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { requestTimeout } from "./request-timeout";

const authPath = "/api/v1/auth";
export const githubLoginPath = authPath + "/github";
const timeoutMs = 5_000;

export type Session =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "signedOut"; demo?: boolean }
  | { kind: "signedIn"; login: string; demo?: boolean };

function readSession(payload: unknown): Session {
  if (typeof payload !== "object" || payload === null || !("user" in payload)) {
    return { kind: "unavailable" };
  }
  const { user } = payload;
  const demo = "demo" in payload && payload.demo === true;
  if (user === null) return { kind: "signedOut", demo };
  if (
    typeof user === "object" &&
    "login" in user &&
    typeof user.login === "string" &&
    user.login.trim()
  ) {
    return { kind: "signedIn", login: user.login, demo };
  }
  return { kind: "unavailable" };
}

export function useSession() {
  const [session, setSession] = useState<Session>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function loadSession() {
      const timeout = requestTimeout(timeoutMs, controller.signal);
      try {
        const response = await fetch(`${authPath}/session`, {
          cache: "no-store",
          redirect: "error",
          signal: timeout.signal,
        });
        if (!response.ok) throw new Error("Session endpoint unavailable");
        const session = readSession(await response.json());
        if (!controller.signal.aborted) setSession(session);
      } catch {
        if (!controller.signal.aborted) setSession({ kind: "unavailable" });
      } finally {
        timeout.dispose();
      }
    }
    void loadSession();
    return () => controller.abort();
  }, [attempt]);

  function retry() {
    setSession({ kind: "loading" });
    setAttempt((value) => value + 1);
  }
  const initialCheck = attempt === 0 && session.kind === "loading";
  return { session, setSession, retry, initialCheck };
}

const returnPathKey = "weforge.loginReturn";
const workspacePath = /^\/workspaces\/[\da-f-]+\/?$/i;

export function rememberWorkspace() {
  try {
    sessionStorage.removeItem(returnPathKey);
    if (workspacePath.test(location.pathname))
      sessionStorage.setItem(
        returnPathKey,
        location.pathname + location.search,
      );
  } catch {
    /* Storage may be disabled for this browser. */
  }
}

function takeWorkspacePath() {
  try {
    const saved = sessionStorage.getItem(returnPathKey);
    sessionStorage.removeItem(returnPathKey);
    if (!saved) return;
    const url = new URL(saved, location.origin);
    if (url.origin === location.origin && workspacePath.test(url.pathname))
      return url.pathname + url.search;
  } catch {
    /* Without a return path the dashboard is still available. */
  }
}

export function restoreWorkspace() {
  if (location.pathname !== "/") return;
  const saved = takeWorkspacePath();
  if (saved) location.replace(saved);
}

const loginMessages = new Map<string, ReactNode>([
  ["CANCELLED", "你已取消 GitHub 授权，随时可以重新登录。"],
  ["INVALID_STATE", "这次登录请求已失效，请从当前页面重新登录。"],
  ["FORBIDDEN", "未能确认组织成员身份，请使用已加入该组织的 GitHub 账号登录。"],
  [
    "ORG_ACCESS",
    <>
      GitHub 拒绝了组织成员查询。请在
      <a
        href="https://github.com/settings/applications"
        target="_blank"
        rel="noreferrer"
      >
        已授权的应用
      </a>
      中检查 WeForge 的组织访问权限，再重新登录。
    </>,
  ],
  ["UNAVAILABLE", "登录服务暂不可用，请稍后重试或查看服务状态。"],
]);

export function consumeLoginMessage() {
  if (location.pathname !== "/welcome") return;
  const reason = new URLSearchParams(location.search).get("loginError");
  if (!reason) return;
  const message = loginMessages.get(reason);
  if (message) {
    // A retry should start from the original invitation, including its file.
    history.replaceState(null, "", takeWorkspacePath() ?? "/welcome");
  }
  return message;
}

export function Account({
  session,
  onLogout,
  dirty,
}: {
  session: Session;
  onLogout: () => void;
  dirty: boolean;
}) {
  const [signingOut, setSigningOut] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);

  async function logout() {
    if (dirty && !window.confirm("还有尚未保存的修改，确定要退出登录吗？"))
      return;
    setSigningOut(true);
    setLogoutFailed(false);
    const timeout = requestTimeout(timeoutMs);
    try {
      const response = await fetch(`${authPath}/logout`, {
        method: "POST",
        redirect: "error",
        signal: timeout.signal,
      });
      if (!response.ok) throw new Error("Logout failed");
      onLogout();
    } catch {
      setLogoutFailed(true);
    } finally {
      timeout.dispose();
      setSigningOut(false);
    }
  }

  return (
    <div
      className="account"
      role="group"
      aria-label={
        "demo" in session && session.demo ? "本地体验账号" : "GitHub 账号"
      }
      lang="zh-CN"
    >
      {session.kind === "loading" && (
        <span role="status">正在检查登录状态</span>
      )}
      {session.kind === "unavailable" && (
        <span role="status">登录暂不可用</span>
      )}
      {session.kind === "signedOut" && (
        <a
          className="button primary"
          href={session.demo ? "/login" : githubLoginPath}
          onClick={rememberWorkspace}
        >
          {session.demo ? (
            <UserRound size={16} aria-hidden="true" />
          ) : (
            <Github aria-hidden="true" size={16} />
          )}
          {session.demo ? "登录本地体验" : "使用 GitHub 登录"}
        </a>
      )}
      {session.kind === "signedIn" && (
        <>
          <span className="account-login" title={session.login}>
            {session.demo ? (
              <UserRound size={16} aria-hidden="true" />
            ) : (
              <Github aria-hidden="true" size={16} />
            )}
            {session.demo && "本地体验 · "}
            {session.login}
          </span>
          <button
            className="button quiet"
            type="button"
            disabled={signingOut}
            onClick={() => void logout()}
          >
            <LogOut aria-hidden="true" size={16} />
            {signingOut ? "正在退出" : "退出"}
          </button>
          {logoutFailed && (
            <span className="account-error" role="status">
              退出失败，请重试
            </span>
          )}
        </>
      )}
    </div>
  );
}
