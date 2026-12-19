import { Download, Users } from "lucide-react";
import { useState } from "react";
import type { Workspace } from "@weforge/protocol/workspaces";
import { workspacesPath } from "@weforge/protocol/workspaces";
import { ApiError, errorMessage } from "./workspace-api";
import { Dialog } from "./dialog";
import { requestTimeout } from "./request-timeout";

export function ProjectActions({
  workspace,
  disabled,
  dirty,
  share,
}: {
  workspace: Workspace;
  disabled: boolean;
  dirty: boolean;
  share: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  async function download() {
    setBusy(true);
    const timeout = requestTimeout(30_000);
    try {
      const response = await fetch(
        workspacesPath + "/" + workspace.id + "/archive",
        {
          cache: "no-store",
          redirect: "error",
          signal: timeout.signal,
        },
      );
      if (!response.ok) throw new ApiError(response.status);
      if (response.headers.get("Content-Type") !== "application/zip")
        throw new Error("Invalid archive");
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download =
        (workspace.name.replace(/[\\/:*?"<>|]/g, "-").slice(0, 80) ||
          "weforge") + ".zip";
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (error) {
      setFailure(
        error instanceof ApiError && error.status === 413
          ? "项目超过 1024 个文件或 16 MiB，无法打包下载。"
          : errorMessage(error),
      );
    } finally {
      timeout.dispose();
      setBusy(false);
    }
  }
  return (
    <div className="project-actions">
      <button
        className="button"
        disabled={disabled || dirty || busy}
        onClick={download}
        title={dirty ? "保存后即可下载" : "下载已保存的协作文件（ZIP）"}
      >
        <Download size={16} aria-hidden="true" />
        {busy ? "正在打包…" : "下载项目"}
      </button>
      <button className="button primary" disabled={disabled} onClick={share}>
        <Users size={16} aria-hidden="true" />
        分享工作区
      </button>
      {failure && (
        <Dialog title="下载失败" onClose={() => setFailure("")}>
          <p role="alert">{failure}</p>
        </Dialog>
      )}
    </div>
  );
}
