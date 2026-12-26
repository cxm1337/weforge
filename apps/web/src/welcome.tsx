import {
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Github,
  Menu,
  Play,
  Plus,
  RefreshCw,
  UserRound,
  X,
} from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";
import { githubLoginPath, rememberWorkspace, type Session } from "./account";
import { Brand } from "./brand";
import { Dialog } from "./dialog";
import { CodePreview, type Sample } from "./preview";
import balloon from "./art/balloon.png";
import key from "./art/key.png";
import folder from "./art/folder.png";
import screens from "./art/screens.png";
import "./welcome.css";

const Playground = lazy(() =>
  import("./playground").catch(() => ({
    default: () => (
      <p role="alert">
        编辑器加载失败。请检查网络连接后<a href={location.href}>刷新页面</a>。
      </p>
    ),
  })),
);
const repository = "https://github.com/weteam-dev/weforge";

const standalone = import.meta.env.MODE === "standalone";
const guide = repository + "/blob/main/docs/getting-started.md";

const offlineSteps = [
  {
    icon: folder,
    title: "选一份示例",
    body: "试试 TypeScript、CSS 或 Markdown。点击代码区，打开两份可以同时输入的文档。",
  },
  {
    icon: screens,
    title: "一起改一句话",
    body: "在 Mia 和 Leo 两边各加一行，再撤销 Mia 的修改。Leo 写下的内容会留下来。",
  },
  {
    icon: key,
    title: "断开，再连上",
    body: "点击「模拟断网」，两边分别输入不同的文字。恢复连接，看看两份内容如何合并。",
  },
];
const offlineQuestions = [
  {
    title: "需要安装软件或登录吗？",
    body: "直接用现代浏览器打开这份网页就能试。示例和编辑器都在文件里，断网也能使用。",
  },
  {
    title: "两边输入的代码会发给谁？",
    body: "两个编辑器都在这一个标签页里。输入内容只保存在本页内存，关闭示例或刷新页面就会清空。",
  },
  {
    title: "怎样邀请真正的队友？",
    body: "按照「搭建工作区」启动团队服务，配置 GitHub 登录。创建工作区后，用「分享工作区」给队友分配权限。",
  },
];
const steps = [
  {
    icon: key,
    title: "使用 GitHub 登录",
    body: "选择组织成员账号，授权 WeForge 读取你的组织成员身份。",
  },
  {
    icon: folder,
    title: "创建工作区",
    body: "给工作区起个名字。从默认的 README.md 开始，或在文件栏新建代码文件。",
  },
  {
    icon: screens,
    title: "邀请队友一起写",
    body: "请队友先登录一次。在「分享工作区」中添加对方的 GitHub 用户名，保存权限后发送链接。",
  },
];

const questions = [
  {
    title: "没有 GitHub 账号，可以先试试吗？",
    body: "可以。点击「体验双人编辑」，在两个编辑器中分别输入、撤销或模拟断网。示例只在当前页面运行，关闭后就会清空。",
  },
  {
    title: "拿到工作区链接后，怎样加入？",
    body: "先用组织成员账号登录一次 WeForge，再请所有者添加你的 GitHub 用户名。获得权限后重新打开链接，或在「我的工作区」中找到它。",
  },
  {
    title: "只读和可编辑有什么区别？",
    body: "只读成员可以打开文件，实时查看队友的修改。可编辑成员还可以新建文件、修改内容。只有工作区所有者能设置成员权限。",
  },
  {
    title: "什么时候可以放心关闭页面？",
    body: "编辑后请等到状态栏显示「已保存」，这表示服务端已经写入你的修改。断网时可切换文件。看到「草稿已存本机」后，即使关闭页面，联网后用同一账号和浏览器打开工作区也能恢复。",
  },
];

function WelcomeHeader({ session }: { session: Session }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <header
      className="welcome-header welcome-width"
      onKeyDown={(event) => {
        if (event.key === "Escape" && expanded) {
          setExpanded(false);
          event.currentTarget.querySelector("button")?.focus();
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setExpanded(false);
      }}
    >
      <Brand />
      <button
        className="welcome-menu"
        aria-label={expanded ? "收起导航" : "展开导航"}
        aria-expanded={expanded}
        aria-controls="welcome-links"
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? <X size={21} /> : <Menu size={21} />}
      </button>
      <nav
        id="welcome-links"
        aria-label="主导航"
        data-expanded={expanded}
        onClick={() => setExpanded(false)}
      >
        <a href="#start">快速开始</a>
        <a href="#faq">常见问题</a>
        {!standalone && <a href="/status">服务状态</a>}
        <a
          href={repository}
          className="repo-link"
          target="_blank"
          rel="noreferrer"
        >
          <Github size={18} aria-hidden="true" />
          GitHub
          <ArrowUpRight size={14} aria-hidden="true" />
        </a>
        {standalone ? (
          <a
            className="welcome-signin"
            href={guide}
            target="_blank"
            rel="noreferrer"
          >
            搭建工作区
          </a>
        ) : (
          <a
            className="welcome-signin"
            href={session.kind === "signedIn" ? "/workspaces" : "/login"}
            onClick={rememberWorkspace}
          >
            {session.kind === "signedIn" ? "我的工作区" : "登录"}
          </a>
        )}
      </nav>
    </header>
  );
}

function LoginAction({
  session,
  retry,
}: {
  session: Session;
  retry: () => void;
}) {
  const [help, setHelp] = useState<"closed" | "open" | "retried">("closed");
  if (session.kind === "signedIn") {
    return (
      <a className="welcome-action" href="/workspaces">
        我的工作区
        <ArrowRight size={18} aria-hidden="true" />
      </a>
    );
  }
  if (session.kind === "signedOut") {
    return (
      <a
        className="welcome-action"
        href={session.demo ? "/login" : githubLoginPath}
        onClick={rememberWorkspace}
      >
        {session.demo ? (
          <UserRound size={19} aria-hidden="true" />
        ) : (
          <Github size={19} aria-hidden="true" />
        )}
        {session.demo ? "登录本地体验" : "使用 GitHub 登录"}
      </a>
    );
  }
  const pending = session.kind === "loading";
  return (
    <>
      <button
        className="welcome-action"
        onClick={() => setHelp("open")}
        disabled={pending}
      >
        <Github size={19} aria-hidden="true" />
        {pending ? "检查登录中…" : "登录帮助"}
      </button>
      {help !== "closed" && (
        <Dialog title="GitHub 登录暂不可用" onClose={() => setHelp("closed")}>
          <p>
            请检查网络连接，或到<a href="/status">服务状态</a>查看 API
            和数据库是否就绪。
          </p>
          <p>
            在本地运行 WeForge 时，还需要
            <a
              href={
                repository + "/blob/main/docs/getting-started.md#github-登录"
              }
              target="_blank"
              rel="noreferrer"
            >
              配置 GitHub 登录
            </a>
            。你也可以先体验双人编辑。
          </p>
          {help === "retried" && !pending && (
            <p role="status">登录服务仍不可用，请检查配置或稍后重试。</p>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="button"
              onClick={() => setHelp("closed")}
            >
              返回
            </button>
            <button
              type="button"
              className="button primary"
              onClick={() => {
                setHelp("retried");
                retry();
              }}
              disabled={pending}
            >
              <RefreshCw size={16} aria-hidden="true" />
              {pending ? "正在检查…" : "重试登录服务"}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}

function GettingStarted({ demo }: { demo: boolean }) {
  const instructions = standalone
    ? offlineSteps
    : demo
      ? [
          {
            icon: key,
            title: "选择一个体验账号",
            body: "用 Mia 担任所有者，另开隐私窗口，以 Leo 的身份一起编辑。",
          },
          {
            icon: folder,
            title: "打开同一个文件",
            body: "进入「一起写代码」，分别打开 server.mjs。在一边改问候语，另一边就能看到。",
          },
          {
            icon: screens,
            title: "换个角色试试",
            body: "以 Sam 的身份打开同一个文件。只读成员可以查看内容和光标，不能改动代码。",
          },
        ]
      : steps;
  return (
    <div className="welcome-width guide">
      <section id="start" aria-labelledby="start-heading">
        <h2 id="start-heading">开始第一次协作</h2>
        <ol className="welcome-steps">
          {instructions.map(({ icon, title, body }) => (
            <li key={title}>
              <img src={icon} width="64" height="56" alt="" />
              <h3>{title}</h3>
              <p>{body}</p>
            </li>
          ))}
        </ol>
      </section>
      <section id="faq" aria-labelledby="faq-heading">
        <h2 id="faq-heading">常见问题</h2>
        <div>
          {(standalone ? offlineQuestions : questions).map(
            ({ title, body }) => (
              <details key={title}>
                <summary>
                  {title}
                  <Plus size={19} aria-hidden="true" />
                </summary>
                <p>{body}</p>
              </details>
            ),
          )}
        </div>
      </section>
    </div>
  );
}

export function Welcome({
  session,
  invited,
  retry,
  loginMessage,
}: {
  session: Session;
  invited: boolean;
  retry: () => void;
  loginMessage?: ReactNode;
}) {
  const [sample, setSample] = useState<Sample>("main.ts");
  const [showDemo, setShowDemo] = useState(location.hash === "#demo");
  const openDemo = () => setShowDemo(true);
  const tryDemo = (
    <button className="welcome-action" onClick={openDemo}>
      <Play size={17} fill="currentColor" aria-hidden="true" />
      体验双人编辑
    </button>
  );
  const demoFirst = !invited && session.kind !== "signedIn";
  return (
    <div className="welcome-page" id="top">
      <div className="welcome-scenery" aria-hidden="true">
        <img
          className="welcome-balloon"
          src={balloon}
          alt=""
          width="36"
          height="48"
        />
      </div>
      <WelcomeHeader session={session} />
      <main>
        <div className="welcome-intro">
          {invited ? (
            <h1>
              加入<span>共享工作区</span>
            </h1>
          ) : (
            <h1>
              打开浏览器，<span>一起写代码</span>
            </h1>
          )}
          {loginMessage ? (
            <p role="alert">{loginMessage}</p>
          ) : invited ? (
            <p>
              {"demo" in session && session.demo
                ? "选择体验账号，"
                : "使用获邀的 GitHub 账号登录，"}
              <span>回到队友分享的工作区。</span>
            </p>
          ) : standalone ? (
            <p>
              一个页面，两位搭档。<span>试试同步输入、撤销和断线重连。</span>
            </p>
          ) : (
            <p>
              和队友实时编辑同一份代码，<span>断线重连后自动合并改动。</span>
            </p>
          )}
          <div className="welcome-actions" id="demo">
            {demoFirst && tryDemo}
            {standalone ? (
              <a className="welcome-action" href="#start">
                怎么玩
                <ArrowRight size={18} aria-hidden="true" />
              </a>
            ) : (
              <LoginAction session={session} retry={retry} />
            )}
            {!demoFirst && tryDemo}
          </div>
        </div>
        <CodePreview sample={sample} onSelect={setSample} onOpen={openDemo} />
        <GettingStarted demo={"demo" in session && !!session.demo} />
      </main>
      <footer className="welcome-width welcome-footer">
        <Brand />
        <a href={repository + "#readme"} target="_blank" rel="noreferrer">
          项目文档 <ArrowUpRight size={15} aria-hidden="true" />
        </a>
        <a href="#top">
          回到顶部 <ArrowUp size={15} aria-hidden="true" />
        </a>
      </footer>
      {showDemo && (
        <Dialog
          title="双人编辑体验"
          className="playground"
          onClose={() => {
            setShowDemo(false);
            if (location.hash === "#demo")
              history.replaceState(null, "", location.href.split("#")[0]);
          }}
        >
          <Suspense fallback={<p role="status">正在加载编辑器…</p>}>
            <Playground sample={sample} />
          </Suspense>
        </Dialog>
      )}
    </div>
  );
}
