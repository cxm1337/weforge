import { FileCode2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  WorkspaceDetail,
  WorkspaceFile,
  WorkspaceRole,
} from "@weforge/protocol/workspaces";
import { loadDrafts, type Draft } from "./drafts";

type Tab = {
  file: WorkspaceFile;
  role: WorkspaceRole;
  dirty: boolean;
  restored: Draft[];
};

function selectedId() {
  return new URLSearchParams(location.search).get("file");
}

function tabKey(userId: string, workspaceId: string) {
  return `weforge.tabs.${userId}.${workspaceId}`;
}

function rememberedTabs(userId: string, workspaceId: string): string[] {
  try {
    const value: unknown = JSON.parse(
      sessionStorage.getItem(tabKey(userId, workspaceId)) ?? "[]",
    );
    if (Array.isArray(value))
      return value.filter((id) => typeof id === "string");
  } catch {
    // The workspace still opens if storage is disabled or the entry is invalid.
  }
  return [];
}

export function workspaceUrl(workspaceId: string, fileId?: string) {
  const base = "/workspaces/" + encodeURIComponent(workspaceId);
  return fileId ? base + "?file=" + encodeURIComponent(fileId) : base;
}

export function useEditorTabs(
  workspaceId: string,
  live: WorkspaceDetail | undefined,
) {
  const [selected, setSelected] = useState(selectedId);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [notice, setNotice] = useState("");
  const [ready, setReady] = useState(false);
  const [original, setOriginal] =
    useState<Pick<WorkspaceDetail, "userId" | "workspace">>();
  const changedAccount = original && live && original.userId !== live.userId;
  const dirty = tabs.some((tab) => tab.dirty);
  const data: WorkspaceDetail | undefined =
    live ??
    (original && dirty
      ? {
          ...original,
          workspace: { ...original.workspace, role: "viewer" },
          files: [],
          members: [],
        }
      : undefined);

  useEffect(() => {
    if (!live || ready) return;
    let cancelled = false;
    const { workspace, userId, files } = live;
    async function restore() {
      let drafts = new Map<string, Draft[]>();
      try {
        if (workspace.role !== "viewer")
          drafts = await loadDrafts(userId, workspace.id);
      } catch {
        if (!cancelled)
          setNotice("无法读取本机草稿。请在关闭页面前等待服务器保存。");
      }
      if (cancelled) return;
      const restored = files.filter((file) => drafts.has(file.id));
      if (restored.length < drafts.size)
        setNotice("部分草稿对应的文件已删除，本机更新未提交。");
      const id =
        selectedId() ??
        restored[0]?.id ??
        files.find((f) => f.name === "README.md")?.id ??
        files[0]?.id ??
        null;
      // Only reopen IDs that are still present in this member's file tree.
      // A direct file link and pending drafts take precedence over stale storage.
      const byId = new Map(files.map((file) => [file.id, file]));
      const ids = new Set(rememberedTabs(userId, workspace.id));
      if (id) ids.add(id);
      for (const file of restored) ids.add(file.id);
      const open = Array.from(ids)
        .map((key) => byId.get(key))
        .filter((file) => file !== undefined);
      setOriginal({ userId, workspace });
      setTabs(
        open.map((file) => ({
          file,
          role: workspace.role,
          dirty: drafts.has(file.id),
          restored: drafts.get(file.id) ?? [],
        })),
      );
      setSelected(id);
      if (id && !selectedId())
        history.replaceState(null, "", workspaceUrl(workspaceId, id));
      setReady(true);
    }
    void restore();
    return () => {
      cancelled = true;
    };
  }, [live, ready, workspaceId]);

  const openIds = JSON.stringify(tabs.map((tab) => tab.file.id));
  useEffect(() => {
    if (!original || !ready || changedAccount) return;
    try {
      sessionStorage.setItem(
        tabKey(original.userId, original.workspace.id),
        openIds,
      );
    } catch {
      // Tab order is optional. Draft persistence has its own error handling.
    }
  }, [original, ready, changedAccount, openIds]);

  // A changed path must not remount a model. Retain detached dirty models for copying.
  useEffect(() => {
    if (!ready) return;
    const files = new Map(live?.files.map((file) => [file.id, file]));
    setTabs((previous) => {
      const next: Tab[] = [];
      for (const tab of previous) {
        const file = files.get(tab.file.id);
        if (live && file)
          next.push({
            ...tab,
            file,
            role: tab.dirty ? tab.role : live.workspace.role,
          });
        else if (tab.dirty) next.push(tab);
      }
      return next;
    });
  }, [live, ready]);

  function openFile(
    id: string | null,
    file = live?.files.find((item) => item.id === id),
  ) {
    if (file && live) {
      const role = live.workspace.role;
      setTabs((previous) =>
        previous.some((tab) => tab.file.id === id)
          ? previous
          : [...previous, { file, role, dirty: false, restored: [] }],
      );
    }
    setSelected(id);
  }
  useEffect(() => {
    function navigate() {
      openFile(selectedId());
    }
    window.addEventListener("popstate", navigate);
    return () => window.removeEventListener("popstate", navigate);
  }, [live]);

  function selectFile(file: WorkspaceFile) {
    if (file.id === selected && tabs.some((tab) => tab.file.id === selected))
      return;
    openFile(file.id, file);
    history.pushState(null, "", workspaceUrl(workspaceId, file.id));
  }

  function closeFile(id: string) {
    const index = tabs.findIndex((tab) => tab.file.id === id);
    if (index < 0 || tabs[index].dirty) return;
    setTabs((previous) =>
      previous.filter((tab) => tab.file.id !== id || tab.dirty),
    );
    if (id === selected) {
      const next = (tabs[index + 1] ?? tabs[index - 1])?.file.id;
      history.replaceState(null, "", workspaceUrl(workspaceId, next));
      setSelected(next ?? null);
    }
  }

  function markDirty(id: string, dirty: boolean) {
    setTabs((previous) => {
      const tab = previous.find((item) => item.file.id === id);
      if (!tab || tab.dirty === dirty) return previous;
      return previous.map((item) =>
        item === tab ? { ...item, dirty, restored: [] } : item,
      );
    });
  }

  const current = tabs.find((tab) => tab.file.id === selected);
  const listed = live?.files.find((file) => file.id === selected);
  const detached =
    current?.dirty && (!listed || live?.workspace.role !== current.role);
  return {
    data: changedAccount ? undefined : data,
    changedAccount,
    ready,
    notice,
    tabs,
    selected,
    listed,
    detached,
    file: current?.file,
    dirty,
    selectFile,
    closeFile,
    markDirty,
  };
}

export function EditorTabs({
  tabs,
  selected,
  selectFile,
  closeFile,
}: Pick<
  ReturnType<typeof useEditorTabs>,
  "tabs" | "selected" | "selectFile" | "closeFile"
>) {
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = strip.current;
    const active = bar?.querySelector<HTMLElement>(
      '[aria-current="page"]',
    )?.parentElement;
    if (!bar || !active) return;
    const left = active.offsetLeft;
    if (left < bar.scrollLeft) bar.scrollLeft = left;
    else if (left + active.offsetWidth > bar.scrollLeft + bar.clientWidth)
      bar.scrollLeft = left + active.offsetWidth - bar.clientWidth;
  }, [selected, tabs.length]);
  if (!tabs.length) return null;
  return (
    <div
      className="editor-tabs"
      role="group"
      aria-label="打开的文件"
      ref={strip}
    >
      {tabs.map(({ file, dirty }) => (
        <div
          key={file.id}
          className="editor-tab"
          data-active={file.id === selected}
        >
          <button
            type="button"
            className="tab-select"
            aria-label={file.name}
            title={file.name}
            aria-current={file.id === selected ? "page" : undefined}
            onClick={() => selectFile(file)}
          >
            <FileCode2 size={14} aria-hidden="true" />
            <span>
              {tabs.some(
                (other) =>
                  other.file.id !== file.id &&
                  other.file.name.split("/").pop() ===
                    file.name.split("/").pop(),
              )
                ? file.name
                : file.name.split("/").pop()}
            </span>
            {dirty && <i aria-label="未保存" title="未保存" />}
          </button>
          <button
            type="button"
            className="tab-close"
            aria-label={"关闭 " + file.name}
            disabled={dirty}
            title={dirty ? "等待保存后可关闭" : "关闭文件"}
            onClick={() => closeFile(file.id)}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}
