import {
  ArrowLeft,
  ArrowRight,
  Check,
  Clipboard,
  FileCode2,
  FilePlus2,
  Folder,
  Github,
  Plus,
  RefreshCw,
  Search,
  Users,
  X,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  createFileSchema,
  createWorkspaceSchema,
  setMemberSchema,
  workspacesPath,
  type Workspace,
  type WorkspaceDetail,
  type WorkspaceFile,
  type WorkspaceMember,
  type WorkspaceRole,
} from "@weforge/protocol/workspaces";
import { ApiError, errorMessage, request, useResource } from "./workspace-api";
import { githubLoginPath, rememberWorkspace } from "./account";
import { Dialog } from "./dialog";
import folder from "./art/folder.png";

const WorkspaceEditor = lazy(async () => ({
  default: (await import("./editor")).WorkspaceEditor,
}));
const roleLabels: Record<WorkspaceRole, string> = {
  owner: "所有者",
  editor: "可编辑",
  viewer: "只读",
};

function workspaceUrl(workspaceId: string, fileId?: string) {
  const base = "/workspaces/" + encodeURIComponent(workspaceId);
  return fileId ? base + "?file=" + encodeURIComponent(fileId) : base;
}

function normalizeFileName(value: string) {
  return value.normalize("NFC").toLowerCase();
}

function Role({ role }: { role: WorkspaceRole }) {
  return (
    <span className="role" data-role={role}>
      {roleLabels[role]}
    </span>
  );
}

function RequestError({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <div className="notice" role="alert">
      <span>{errorMessage(error)}</span>
      {error instanceof ApiError && error.status === 401 ? (
        <a
          className="button"
          href={githubLoginPath}
          onClick={rememberWorkspace}
        >
          重新登录
        </a>
      ) : (
        <button type="button" className="button" onClick={retry}>
          <RefreshCw size={15} aria-hidden="true" />
          重试
        </button>
      )}
    </div>
  );
}

function CreateDialog({
  kind,
  onCreate,
  onClose,
}: {
  kind: "workspace" | "file";
  onCreate: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const file = kind === "file";
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = (file ? createFileSchema : createWorkspaceSchema).safeParse({
      name,
    });
    if (!parsed.success) {
      setError(
        file
          ? "请输入有效的根目录文件名，不能包含路径。"
          : "请输入有效的工作区名称。",
      );
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onCreate(parsed.data.name);
      onClose();
    } catch (reason) {
      setError(errorMessage(reason, file ? "file" : undefined));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={file ? "新建文件" : "创建工作区"}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form onSubmit={submit}>
        <label className="field">
          {file ? "文件名" : "工作区名称"}
          <input
            autoFocus
            required
            maxLength={file ? 255 : 100}
            placeholder={file ? "例如 index.ts" : "例如 前端工具库"}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button
            className="button"
            type="button"
            onClick={onClose}
            disabled={busy}
          >
            取消
          </button>
          <button className="button primary" disabled={busy}>
            {busy ? "正在创建…" : "创建"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function Dashboard({ login }: { login: string }) {
  const { data, error, refresh } = useResource<{ workspaces: Workspace[] }>(
    workspacesPath,
  );
  const [creating, setCreating] = useState(false);
  async function create(name: string) {
    const { workspace } = await request<{ workspace: Workspace }>(
      workspacesPath,
      { name },
    );
    location.assign(workspaceUrl(workspace.id));
  }
  return (
    <main className="shell dashboard">
      <div className="section-heading">
        <div>
          <h1>我的工作区</h1>
          {data && data.workspaces.length > 0 && (
            <p className="subtle">{data.workspaces.length} 个工作区</p>
          )}
        </div>
        {data?.workspaces.length !== 0 && (
          <button className="button primary" onClick={() => setCreating(true)}>
            <Plus size={17} aria-hidden="true" />
            创建工作区
          </button>
        )}
      </div>
      {error && <RequestError error={error} retry={refresh} />}
      {!error && !data && <p role="status">正在获取工作区…</p>}
      {data &&
        (data.workspaces.length ? (
          <div className="directory">
            <div className="directory-row directory-head" aria-hidden="true">
              <span>工作区名称</span>
              <span>我的权限</span>
              <span />
            </div>
            <ul className="directory-list" aria-label="我的工作区">
              {data.workspaces.map((workspace) => (
                <li key={workspace.id}>
                  <a
                    className="directory-row"
                    href={workspaceUrl(workspace.id)}
                  >
                    <span className="workspace-name">
                      <span className="folder-icon">
                        <Folder size={21} aria-hidden="true" />
                      </span>
                      <strong>{workspace.name}</strong>
                    </span>
                    <Role role={workspace.role} />
                    <ArrowRight size={17} aria-hidden="true" />
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="empty first-workspace">
            <img src={folder} width="64" height="56" alt="" />
            <h2>创建你的第一个工作区</h2>
            <p>从 README.md 开始，写下想法，再邀请队友一起编辑。</p>
            <button
              className="button primary"
              onClick={() => setCreating(true)}
            >
              <Plus size={17} aria-hidden="true" />
              创建工作区
            </button>
            <p>
              要加入已有工作区？请所有者添加 <strong>@{login}</strong>，然后
              <button
                type="button"
                className="refresh-workspaces"
                onClick={refresh}
              >
                刷新列表
              </button>
              。
            </p>
          </div>
        ))}
      {creating && (
        <CreateDialog
          kind="workspace"
          onCreate={create}
          onClose={() => setCreating(false)}
        />
      )}
    </main>
  );
}

function ShareDialog({
  detail,
  onMember,
  onClose,
}: {
  detail: WorkspaceDetail;
  onMember: (member: WorkspaceMember) => void;
  onClose: () => void;
}) {
  const [login, setLogin] = useState("");
  const [role, setRole] = useState<"editor" | "viewer">("editor");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const loginInput = useRef<HTMLInputElement>(null);
  const linkInput = useRef<HTMLInputElement>(null);
  const url = new URL(workspaceUrl(detail.workspace.id), location.origin).href;
  async function grant(event: FormEvent) {
    event.preventDefault();
    const parsed = setMemberSchema.safeParse({
      login: login.trim().replace(/^@/, ""),
      role,
    });
    setError("");
    setNotice("");
    if (!parsed.success) {
      setError("请输入有效的 GitHub 用户名。");
      return;
    }
    setBusy(true);
    try {
      const { member } = await request<{ member: WorkspaceMember }>(
        workspacesPath + "/" + detail.workspace.id + "/members",
        parsed.data,
      );
      onMember(member);
      setNotice(
        "已将 " +
          member.login +
          " 的权限设为“" +
          roleLabels[member.role] +
          "”。",
      );
      setLogin("");
    } catch (reason) {
      setError(errorMessage(reason, "member"));
    } finally {
      setBusy(false);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setManual(false);
    } catch {
      linkInput.current?.select();
      setManual(true);
    }
  }
  const owner = detail.workspace.role === "owner";
  return (
    <Dialog title="分享工作区" onClose={onClose}>
      <div className="share-link">
        <label className="field">
          工作区链接
          <input ref={linkInput} readOnly value={url} />
        </label>
        <button className="button" type="button" onClick={() => void copy()}>
          {copied ? (
            <Check size={16} aria-hidden="true" />
          ) : (
            <Clipboard size={16} aria-hidden="true" />
          )}
          {copied ? "已复制" : "复制链接"}
        </button>
      </div>
      <p className="field-hint" role="status">
        {manual
          ? "请手动复制选中的链接。"
          : "拥有此工作区权限的成员可以通过链接进入。"}
      </p>
      {owner && (
        <form className="grant-form" onSubmit={grant}>
          <div className="grant-fields">
            <label className="field">
              GitHub 用户名
              <input
                ref={loginInput}
                value={login}
                maxLength={256}
                placeholder="例如 octocat"
                required
                onChange={(e) => setLogin(e.target.value)}
              />
            </label>
            <label className="field">
              权限
              <select
                value={role}
                onChange={(e) => setRole(e.target.value as "editor" | "viewer")}
              >
                <option value="editor">可编辑</option>
                <option value="viewer">只读</option>
              </select>
            </label>
          </div>
          <p className="field-hint">
            添加成员前，请对方先用组织账号登录一次 WeForge。
          </p>
          <button className="button primary" disabled={busy}>
            {busy ? "正在保存…" : "保存成员权限"}
          </button>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {notice && (
            <p className="success" role="status">
              {notice}
            </p>
          )}
        </form>
      )}
      <h3 className="member-heading">
        工作区成员 <span>{detail.members.length}</span>
      </h3>
      <ul className="members">
        {detail.members.map((member) => (
          <li key={member.login}>
            <span className="member-name">
              <Github size={16} aria-hidden="true" />
              {member.login}
            </span>
            {owner && member.role !== "owner" ? (
              <button
                type="button"
                className="member-role"
                title={"修改 " + member.login + " 的权限"}
                aria-label={"修改 " + member.login + " 的权限"}
                onClick={() => {
                  setLogin(member.login);
                  setRole(member.role === "viewer" ? "viewer" : "editor");
                  setError("");
                  setNotice("");
                  loginInput.current?.focus();
                }}
              >
                {roleLabels[member.role]}
              </button>
            ) : (
              <Role role={member.role} />
            )}
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

export function WorkspacePage({
  workspaceId,
  login,
  onDirtyChange,
}: {
  workspaceId: string;
  login: string;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const path = workspacesPath + "/" + encodeURIComponent(workspaceId);
  const { data, setData, error, refresh } = useResource<WorkspaceDetail>(path);
  const [dialog, setDialog] = useState<"share" | "file" | null>(null);
  const [filter, setFilter] = useState("");
  const filterInput = useRef<HTMLInputElement>(null);
  const selected = new URLSearchParams(location.search).get("file");
  const file = selected
    ? data?.files.find((item) => item.id === selected)
    : (data?.files.find((item) => item.name === "README.md") ?? data?.files[0]);
  const keyword = normalizeFileName(filter.trim());
  const visibleFiles = useMemo(
    () =>
      data?.files.filter((item) =>
        normalizeFileName(item.name).includes(keyword),
      ) ?? [],
    [data?.files, keyword],
  );
  const filtering = keyword.length > 0;
  const currentHidden =
    filtering && file !== undefined && !visibleFiles.includes(file);
  useEffect(() => {
    if (data)
      document.title = [file?.name, data.workspace.name, "WeForge"]
        .filter(Boolean)
        .join(" · ");
  }, [data, file]);
  async function createFile(name: string) {
    const { file } = await request<{ file: WorkspaceFile }>(path + "/files", {
      name,
    });
    setData(
      (prev) =>
        prev && {
          ...prev,
          files: [...prev.files, file].sort((a, b) =>
            a.name.localeCompare(b.name),
          ),
        },
    );
    location.assign(workspaceUrl(workspaceId, file.id));
  }
  function updateMember(member: WorkspaceMember) {
    setData(
      (prev) =>
        prev && {
          ...prev,
          members: [
            ...prev.members.filter(
              (item) => item.login.toLowerCase() !== member.login.toLowerCase(),
            ),
            member,
          ],
        },
    );
  }
  return (
    <main className="shell workspace-shell">
      <a href="/" className="back-link">
        <ArrowLeft size={15} aria-hidden="true" />
        我的工作区
      </a>
      {error && <RequestError error={error} retry={refresh} />}
      {!data && !error && <p role="status">正在打开工作区…</p>}
      {data && (
        <>
          <div className="section-heading workspace-heading">
            <div className="workspace-title">
              <h1>{data.workspace.name}</h1>
              <Role role={data.workspace.role} />
            </div>
            <button className="button" onClick={() => setDialog("share")}>
              <Users size={16} aria-hidden="true" />
              分享工作区
            </button>
          </div>
          <div className="workbench">
            <aside className="file-sidebar" aria-label="工作区文件">
              <div className="file-heading">
                <h2>文件</h2>
                <div className="tools">
                  <button
                    type="button"
                    title="刷新文件列表"
                    aria-label="刷新文件列表"
                    className="icon-button"
                    onClick={refresh}
                  >
                    <RefreshCw size={15} aria-hidden="true" />
                  </button>
                  {data.workspace.role !== "viewer" && (
                    <button
                      type="button"
                      title="新建文件"
                      aria-label="新建文件"
                      className="icon-button"
                      onClick={() => setDialog("file")}
                    >
                      <FilePlus2 size={16} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
              <label className="file-filter">
                <Search size={14} aria-hidden="true" />
                <input
                  ref={filterInput}
                  type="search"
                  value={filter}
                  placeholder="筛选文件"
                  aria-label="按文件名筛选"
                  aria-controls="workspace-file-list"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setFilter(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setFilter("");
                    }
                  }}
                />
                {filter && (
                  <button
                    type="button"
                    className="file-filter-clear"
                    title="清除筛选"
                    aria-label="清除筛选"
                    onClick={() => {
                      setFilter("");
                      filterInput.current?.focus();
                    }}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                )}
              </label>
              {filtering && visibleFiles.length > 0 && (
                <p className="file-filter-count" role="status">
                  显示 {visibleFiles.length} / {data.files.length} 个文件
                </p>
              )}
              {currentHidden && (
                <p className="file-filter-current">
                  当前打开：{file.name}（已被筛选隐藏）
                </p>
              )}
              {visibleFiles.length > 0 ? (
                <nav
                  id="workspace-file-list"
                  aria-label="文件列表"
                  className="file-links"
                >
                  {visibleFiles.map((item) => (
                    <a
                      key={item.id}
                      href={workspaceUrl(workspaceId, item.id)}
                      aria-current={item.id === file?.id ? "page" : undefined}
                      title={item.name}
                    >
                      <FileCode2 size={16} aria-hidden="true" />
                      <span>{item.name}</span>
                    </a>
                  ))}
                </nav>
              ) : filtering ? (
                <p className="file-filter-empty" role="status">
                  没有匹配的文件
                </p>
              ) : null}
            </aside>
            <div className="editor-slot">
              {file ? (
                <Suspense fallback={<p role="status">正在加载编辑器…</p>}>
                  <WorkspaceEditor
                    key={file.id}
                    workspaceId={workspaceId}
                    fileId={file.id}
                    fileName={file.name}
                    role={data.workspace.role}
                    login={login}
                    onDirtyChange={onDirtyChange}
                  />
                </Suspense>
              ) : (
                <div className="empty">
                  <FileCode2 size={30} aria-hidden="true" />
                  <h2>{selected ? "找不到这个文件" : "还没有文件"}</h2>
                  <p>
                    {selected
                      ? "请在文件列表中选择其他文件。"
                      : data.workspace.role === "viewer"
                        ? "工作区成员创建的文件会出现在这里。"
                        : "新建一个文件即可开始编辑。"}
                  </p>
                </div>
              )}
            </div>
          </div>
          {dialog === "share" && (
            <ShareDialog
              detail={data}
              onMember={updateMember}
              onClose={() => setDialog(null)}
            />
          )}
          {dialog === "file" && (
            <CreateDialog
              kind="file"
              onCreate={createFile}
              onClose={() => setDialog(null)}
            />
          )}
        </>
      )}
    </main>
  );
}
