import {
  ArrowLeft,
  ArrowRight,
  Check,
  Clipboard,
  FileCode2,
  FilePlus2,
  Github,
  Plus,
  RefreshCw,
  Search,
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
import { rememberWorkspace } from "./account";
import { Dialog } from "./dialog";
import { FileDialog, FileList, invalidPath } from "./file-tree";
import { RuntimePanel } from "./runtime";
import { ProjectActions } from "./download";
import balloon from "./art/balloon.png";
import folder from "./art/folder.png";
import screens from "./art/screens.png";
import "./dashboard.css";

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
        <a className="button" href="/login" onClick={rememberWorkspace}>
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
  onCreate: (name: string, template?: "node") => Promise<void>;
  onClose: () => void;
}) {
  const file = kind === "file";
  const [name, setName] = useState("");
  const [template, setTemplate] = useState<"empty" | "node">("empty");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = (file ? createFileSchema : createWorkspaceSchema).safeParse({
      name,
    });
    if (!parsed.success) {
      setError(file ? invalidPath : "请输入有效的工作区名称。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onCreate(
        parsed.data.name,
        !file && template === "node" ? "node" : undefined,
      );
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
          {file ? "文件路径" : "工作区名称"}
          <input
            autoFocus
            required
            maxLength={file ? 512 : 100}
            placeholder={file ? "例如 src/index.ts" : "例如 前端工具库"}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {file ? (
          <p className="field-hint">
            用 / 分隔目录和文件名，缺少的目录会自动创建。
          </p>
        ) : (
          <label className="field workspace-template">
            项目模板
            <select
              value={template}
              onChange={(event) =>
                setTemplate(event.target.value === "node" ? "node" : "empty")
              }
            >
              <option value="empty">空白</option>
              <option value="node">Node.js 示例</option>
            </select>
          </label>
        )}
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

export function Dashboard({ login, demo }: { login: string; demo?: boolean }) {
  const { data, error, refresh } = useResource<{ workspaces: Workspace[] }>(
    workspacesPath,
  );
  const [creating, setCreating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState("");
  const [role, setRole] = useState<WorkspaceRole | "all">("all");
  const search = useRef<HTMLInputElement>(null);
  const keyword = query.trim().toLowerCase();
  const matches = (data?.workspaces ?? []).filter((workspace) =>
    workspace.name.toLowerCase().includes(keyword),
  );
  const visible =
    role === "all" ? matches : matches.filter((item) => item.role === role);
  useEffect(() => setRefreshing(false), [data, error]);

  function reload() {
    setRefreshing(true);
    refresh();
  }
  async function create(name: string, template?: "node") {
    const { workspace } = await request<{ workspace: Workspace }>(
      workspacesPath,
      { name, template },
    );
    location.assign(workspaceUrl(workspace.id));
  }
  return (
    <main className="shell dashboard">
      <div className="dashboard-welcome">
        <img className="dashboard-balloon" src={balloon} alt="" />
        <p>
          你好，<strong title={login}>{login}</strong>
        </p>
        <h1>我的工作区</h1>
        <button className="button primary" onClick={() => setCreating(true)}>
          <Plus size={17} aria-hidden="true" />
          创建工作区
        </button>
      </div>
      {error && <RequestError error={error} retry={reload} />}
      {!error && !data && <p role="status">正在获取工作区…</p>}
      {data &&
        (data.workspaces.length ? (
          <>
            <div className="dashboard-tools">
              <div
                className="dashboard-roles"
                role="group"
                aria-label="按权限筛选"
              >
                {(["all", "owner", "editor", "viewer"] as const).map(
                  (value) => (
                    <button
                      type="button"
                      key={value}
                      aria-pressed={role === value}
                      onClick={() => setRole(value)}
                    >
                      {value === "all" ? "全部" : roleLabels[value]}
                      <span>
                        {value === "all"
                          ? matches.length
                          : matches.filter((item) => item.role === value)
                              .length}
                      </span>
                    </button>
                  ),
                )}
              </div>
              <label className="dashboard-search">
                <Search size={16} aria-hidden="true" />
                <input
                  ref={search}
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索工作区"
                  aria-label="按名称搜索工作区"
                  autoComplete="off"
                  spellCheck={false}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setQuery("");
                  }}
                />
              </label>
              <button
                className="button dashboard-refresh"
                type="button"
                aria-label="刷新列表"
                title="刷新列表"
                onClick={reload}
                disabled={refreshing}
              >
                <RefreshCw size={16} aria-hidden="true" />
                <span>{refreshing ? "刷新中…" : "刷新列表"}</span>
              </button>
            </div>
            {visible.length ? (
              <div className="directory" aria-busy={refreshing}>
                <div
                  className="directory-row directory-head"
                  aria-hidden="true"
                >
                  <span>工作区名称</span>
                  <span>我的权限</span>
                  <span />
                </div>
                <ul className="directory-list" aria-label="我的工作区">
                  {visible.map((workspace) => (
                    <li key={workspace.id}>
                      <a
                        className="directory-row"
                        href={workspaceUrl(workspace.id)}
                      >
                        <span className="workspace-name">
                          <img src={folder} width="32" height="28" alt="" />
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
              <div className="empty dashboard-no-results">
                <Search size={26} aria-hidden="true" />
                <h2 role="status">没有匹配的工作区</h2>
                <button
                  className="button"
                  onClick={() => {
                    setQuery("");
                    setRole("all");
                    search.current?.focus();
                  }}
                >
                  清除筛选
                </button>
              </div>
            )}
            {demo && (
              <div className="dashboard-tip">
                <img src={screens} width="32" height="28" alt="" />
                <p>
                  想试试双人协作？在隐私窗口登录另一个体验账号，打开同一个工作区。
                </p>
              </div>
            )}
          </>
        ) : (
          <div className="empty first-workspace">
            <img src={folder} width="64" height="56" alt="" />
            <h2>创建你的第一个工作区</h2>
            <p>点击「创建工作区」，从空白项目或 Node.js 示例开始。</p>
            <p>
              要加入已有工作区？请所有者添加 <strong>@{login}</strong>，然后
              <button
                type="button"
                className="refresh-workspaces"
                onClick={reload}
                disabled={refreshing}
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
  onRemove,
  onClose,
}: {
  detail: WorkspaceDetail;
  onMember: (member: WorkspaceMember) => void;
  onRemove: (id: string) => void;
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
  async function remove(member: WorkspaceMember) {
    if (
      busy ||
      !window.confirm(
        "确定移除 " + member.login + "？对方将无法再访问该工作区。",
      )
    )
      return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await request(
        workspacesPath +
          "/" +
          detail.workspace.id +
          "/members/" +
          member.id +
          "/remove",
        {},
      );
      onRemove(member.id);
      setNotice("已移除 " + member.login + "。");
      if (login.toLowerCase() === member.login.toLowerCase()) setLogin("");
    } catch (reason) {
      setError(
        reason instanceof ApiError && reason.status === 404
          ? "成员已变更，请刷新列表后重试。"
          : errorMessage(reason, "member"),
      );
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
          <li key={member.id}>
            <span className="member-name">
              <Github size={16} aria-hidden="true" />
              {member.login}
            </span>
            {owner && member.role !== "owner" ? (
              <div className="member-actions">
                <button
                  type="button"
                  disabled={busy}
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
                <button
                  type="button"
                  className="member-role member-remove"
                  disabled={busy}
                  aria-label={"移除成员 " + member.login}
                  onClick={() => void remove(member)}
                >
                  移除
                </button>
              </div>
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
  demo,
  onDirtyChange,
}: {
  workspaceId: string;
  login: string;
  demo?: boolean;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const path = workspacesPath + "/" + encodeURIComponent(workspaceId);
  const {
    data: live,
    setData,
    error,
    refresh,
  } = useResource<WorkspaceDetail>(path);
  const [dialog, setDialog] = useState<"share" | "file" | null>(null);
  const [filter, setFilter] = useState("");
  const filterInput = useRef<HTMLInputElement>(null);
  const [managed, setManaged] = useState<WorkspaceFile | null>(null);
  const revisions = useRef(new Map<string, bigint>());
  function manageFile(file: WorkspaceFile) {
    const observed = revisions.current.get(file.id);
    setManaged(
      observed !== undefined && observed > BigInt(file.revision)
        ? { ...file, revision: observed.toString() }
        : file,
    );
  }
  const [selected, setSelected] = useState(() =>
    new URLSearchParams(location.search).get("file"),
  );
  const [blockedFile, setBlockedFile] = useState<string | null>(null);
  // Keep the editor mounted even when a refresh reports a deletion or a
  // revoked membership. The user can still copy their unacknowledged edits.
  const [draft, setDraft] = useState<{
    file: WorkspaceFile;
    workspace: Workspace;
  } | null>(null);
  const data: WorkspaceDetail | undefined =
    live ??
    (draft
      ? {
          workspace: { ...draft.workspace, role: "viewer" },
          files: [],
          members: [],
        }
      : undefined);
  const listed = selected
    ? data?.files.find((item) => item.id === selected)
    : (data?.files.find((item) => item.name === "README.md") ?? data?.files[0]);
  const file = listed ?? draft?.file;
  const detached =
    draft && (!listed || live?.workspace.role !== draft.workspace.role);
  function selectFile(id: string) {
    if (id === selected) return;
    if (draft) {
      setBlockedFile(id);
      return;
    }
    history.pushState(null, "", workspaceUrl(workspaceId, id));
    setSelected(id);
  }
  useEffect(() => {
    // Same-document navigations don't trigger beforeunload. Keep a pending
    // draft mounted even if the user goes back while offline.
    function onNavigate() {
      const next = new URLSearchParams(location.search).get("file");
      if (draft && next !== draft.file.id) {
        history.replaceState(
          null,
          "",
          workspaceUrl(workspaceId, draft.file.id),
        );
        setBlockedFile(next);
      } else setSelected(next);
    }
    window.addEventListener("popstate", onNavigate);
    return () => window.removeEventListener("popstate", onNavigate);
  }, [draft, workspaceId]);
  useEffect(() => {
    // Resolve the initial README (or first file) once. A move, a new README
    // or a changed sort order must not silently switch the active document.
    if (!selected && file) {
      setSelected(file.id);
      history.replaceState(null, "", workspaceUrl(workspaceId, file.id));
    }
  }, [selected, workspaceId, file]);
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
    filtering && listed !== undefined && !visibleFiles.includes(listed);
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
          files: [
            ...prev.files.filter((entry) => entry.id !== file.id),
            file,
          ].sort((a, b) => a.name.localeCompare(b.name)),
        },
    );
    setFilter("");
    selectFile(file.id);
  }
  function changeFile(
    previous: WorkspaceFile,
    replacement: WorkspaceFile | null,
  ) {
    setData(
      (prev) =>
        prev && {
          ...prev,
          files: prev.files
            .flatMap((item) =>
              item.id !== previous.id
                ? [item]
                : replacement
                  ? [replacement]
                  : [],
            )
            .sort((a, b) => a.name.localeCompare(b.name)),
        },
    );
    if (!replacement && selected === previous.id && !draft) {
      history.replaceState(null, "", workspaceUrl(workspaceId));
      setSelected(null);
    }
  }
  function updateMember(member: WorkspaceMember) {
    setData(
      (prev) =>
        prev && {
          ...prev,
          members: [
            ...prev.members.filter((item) => item.id !== member.id),
            member,
          ],
        },
    );
  }
  function removeMember(id: string) {
    setData(
      (prev) =>
        prev && {
          ...prev,
          members: prev.members.filter((item) => item.id !== id),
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
            <ProjectActions
              workspace={data.workspace}
              disabled={!live}
              dirty={!!draft}
              share={() => setDialog("share")}
            />
          </div>
          {live && (
            <RuntimePanel
              workspaceId={workspaceId}
              demo={!!demo}
              editable={live.workspace.role !== "viewer"}
              dirty={!!draft}
              onFilesChanged={refresh}
            />
          )}
          {detached && (
            <p className="notice" role="alert">
              文件或权限已变更。请在关闭页面前复制未保存的内容。
            </p>
          )}
          {blockedFile && draft && (
            <p className="notice" role="status">
              当前文件还有未保存的修改。请等保存后再切换，或
              <a
                href={workspaceUrl(workspaceId, blockedFile)}
                target="_blank"
                rel="noopener"
              >
                在新标签页打开目标文件
              </a>
            </p>
          )}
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
              <div className="file-filter">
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
              </div>
              {filtering && visibleFiles.length > 0 && (
                <p className="file-filter-count" role="status">
                  显示 {visibleFiles.length} / {data.files.length} 个文件
                </p>
              )}
              {currentHidden && (
                <p className="file-filter-current">
                  当前打开：<span title={listed.name}>{listed.name}</span>
                  （已被筛选隐藏）
                </p>
              )}
              <FileList
                files={visibleFiles}
                activeId={file?.id}
                filtering={filtering}
                href={(id) => workspaceUrl(workspaceId, id)}
                onSelect={selectFile}
                onManage={
                  data.workspace.role === "viewer" ? undefined : manageFile
                }
              />
            </aside>
            <div className="editor-slot">
              {file ? (
                <Suspense fallback={<p role="status">正在加载编辑器…</p>}>
                  <WorkspaceEditor
                    key={file.id}
                    workspaceId={workspaceId}
                    fileId={file.id}
                    fileName={file.name}
                    role={draft?.workspace.role ?? data.workspace.role}
                    login={login}
                    onWorkspaceChange={refresh}
                    onRevision={(revision) => {
                      const number = BigInt(revision);
                      if (number > (revisions.current.get(file.id) ?? 0n))
                        revisions.current.set(file.id, number);
                    }}
                    onDirtyChange={(dirty) => {
                      if (!dirty) setBlockedFile(null);
                      setDraft((prev) =>
                        dirty
                          ? (prev ?? { file, workspace: data.workspace })
                          : null,
                      );
                      onDirtyChange(dirty);
                    }}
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
          {managed && data.workspace.role !== "viewer" && (
            <FileDialog
              workspaceId={workspaceId}
              file={managed}
              dirty={draft?.file.id === managed.id}
              onChanged={(replacement) => changeFile(managed, replacement)}
              onClose={() => setManaged(null)}
            />
          )}
          {live && dialog === "share" && (
            <ShareDialog
              detail={data}
              onMember={updateMember}
              onRemove={removeMember}
              onClose={() => setDialog(null)}
            />
          )}
          {data.workspace.role !== "viewer" && dialog === "file" && (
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
