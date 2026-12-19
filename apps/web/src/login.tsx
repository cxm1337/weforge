import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  Copy,
  Github,
  RefreshCw,
} from "lucide-react";
import { useState } from "react";
import { Brand } from "./brand";
import { githubLoginPath, type Session } from "./account";
import { teammates } from "./preview";
import balloon from "./art/balloon.png";
import sam from "./art/sam.png";
import key from "./art/key.png";
import "./login.css";

const demoUsers = [
  { ...teammates[0], role: "所有者" },
  { ...teammates[1], role: "可编辑" },
  { name: "Sam", role: "只读", avatar: sam },
];

function DemoAccounts() {
  return (
    <>
      <p>
        选择一个本地身份。用另一个浏览器或隐私窗口登录队友账号，就能一起编辑。
      </p>
      <div className="demo-accounts">
        {demoUsers.map(({ name, role, avatar }) => (
          <form method="post" action={"/api/v1/auth/demo/" + name} key={name}>
            <button type="submit">
              <img src={avatar} alt="" width="32" height="32" />
              <strong>{name}</strong>
              <span>{role}</span>
              <ArrowRight size={17} aria-hidden="true" />
            </button>
          </form>
        ))}
      </div>
      <p className="login-note">
        体验账号只在本机生效，停止体验服务后数据清空。请勿填写私人信息。
      </p>
    </>
  );
}

function Help({ retry }: { retry: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <p role="status">
        暂时连不上登录服务。请确认 API 和数据库已启动，并检查 GitHub 登录配置。
      </p>
      <button className="button primary login-button" onClick={retry}>
        <RefreshCw size={17} aria-hidden="true" /> 重新检查
      </button>
      <div className="login-support">
        <a href="/status">服务状态</a>
        <a
          href="https://github.com/weteam-dev/weforge/blob/main/docs/getting-started.md#github-登录"
          target="_blank"
          rel="noreferrer"
        >
          配置 GitHub 登录 <ArrowUpRight size={14} aria-hidden="true" />
        </a>
      </div>
      <div className="login-alternative">
        <strong>只想在本机试试？</strong>
        <p>安装依赖后，在仓库根目录运行以下命令，打开终端打印的体验地址。</p>
        <button
          type="button"
          className="copy-demo"
          aria-label="复制本地体验命令"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText("npm run demo");
              setCopied(true);
            } catch {
              window
                .getSelection()
                ?.selectAllChildren(document.getElementById("demo-command")!);
            }
          }}
        >
          <code id="demo-command">npm run demo</code>
          {copied ? (
            <>
              <Check size={16} /> 已复制
            </>
          ) : (
            <Copy size={16} aria-hidden="true" />
          )}
        </button>
      </div>
    </>
  );
}

export function Login({
  session,
  retry,
}: {
  session: Session;
  retry: () => void;
}) {
  const demo = "demo" in session && session.demo;
  const signedIn = session.kind === "signedIn";
  return (
    <main className="login-page">
      <header>
        <Brand />
        <a href="/welcome">
          <ArrowLeft size={16} aria-hidden="true" />
          使用指南
        </a>
      </header>
      <div className="login-stage">
        <img
          className="login-balloon"
          src={balloon}
          width="72"
          height="96"
          alt=""
        />
        <section className="login-panel" aria-labelledby="login-title">
          <img className="login-key" src={key} alt="" width="64" height="56" />
          <h1 id="login-title">
            {signedIn ? "欢迎回来" : demo ? "登录本地体验" : "登录 WeForge"}
          </h1>
          {session.kind === "loading" && <p role="status">正在检查登录状态…</p>}
          {signedIn && (
            <>
              <p>
                你已使用 <strong>@{session.login}</strong> 登录
                {demo ? "本地体验" : " WeForge"}。
              </p>
              <a className="button primary login-button" href="/workspaces">
                我的工作区 <ArrowRight size={17} aria-hidden="true" />
              </a>
            </>
          )}
          {session.kind === "unavailable" && <Help retry={retry} />}
          {session.kind === "signedOut" &&
            (session.demo ? (
              <DemoAccounts />
            ) : (
              <>
                <p>
                  使用已加入团队组织的 GitHub
                  账号，创建工作区或继续和队友一起写代码。
                </p>
                <a
                  className="button primary login-button"
                  href={githubLoginPath}
                >
                  <Github size={19} aria-hidden="true" />
                  使用 GitHub 登录
                </a>
                <p className="login-note">
                  WeForge 会向 GitHub
                  核实你的组织成员身份。加入已有工作区还需要所有者授权。
                </p>
              </>
            ))}
        </section>
        <a className="login-guide" href="/welcome#demo">
          免登录体验双人编辑 <ArrowRight size={16} aria-hidden="true" />
        </a>
      </div>
    </main>
  );
}
