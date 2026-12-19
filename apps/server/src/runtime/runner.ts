import {
  runnerConflictSchema,
  runnerStatusSchema,
  type ExternalChange,
  type RunnerStatus,
  type RuntimeStatus,
} from "@weforge/protocol/runtime";

export interface RunnerConfig {
  runnerUrl: string;
  token: string;
}

export interface SourceFile {
  id: string;
  name: string;
  revision: string;
  content: string;
  acceptDigest?: string;
}

export interface RunnerCommand {
  action: "start" | "stop";
  generation: 1;
  operationSequence: number;
  requestId: string;
  idempotencyKey: string;
  files?: SourceFile[];
  accepted?: { id: string; acceptDigest: string }[];
}

export class RuntimeError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function inaccessible() {
  return new RuntimeError(
    403,
    "FORBIDDEN",
    "当前账号没有操作这个工作区的权限。",
  );
}
export function tooLarge() {
  return new RuntimeError(
    413,
    "RESOURCE_EXHAUSTED",
    "运行目录最多容纳 256 个文本文件，正文合计不能超过 4 MiB。请减少文件后重试。",
  );
}
export function stale() {
  return new RuntimeError(
    409,
    "STALE_OPERATION",
    "操作已过期，请刷新运行状态后重试。",
  );
}
function offline() {
  return new RuntimeError(
    503,
    "UNAVAILABLE",
    "暂时无法访问运行环境，请检查 Runner 和 Docker 后重试。",
  );
}

export function runtimeStatus(
  info: RunnerStatus,
  canPreview: boolean,
): RuntimeStatus {
  const { state, reason } = info;
  const message =
    state !== "failed"
      ? undefined
      : reason === "OOM_KILLED"
        ? "容器内存超限，请减少内存占用后重新启动。"
        : reason === "CONTAINER_EXITED"
          ? "运行容器意外退出，请重新启动。"
          : "运行环境未能就绪，请检查 Docker 和项目文件。";
  return {
    state,
    preview: canPreview && state === "running" && !!info.previewPort,
    reason: message,
  };
}

export function readRunnerConfig(
  env: NodeJS.ProcessEnv = process.env,
): RunnerConfig | undefined {
  const token = env.RUNNER_TOKEN;
  if (!token) return;
  const url = new URL(env.RUNNER_URL ?? "http://127.0.0.1:3002");
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error(
      "RUNNER_URL must be an http://127.0.0.1:port origin for local execution",
    );
  return { runnerUrl: url.origin, token };
}

// No request headers or URLs from the browser are passed through to Docker.
export class RunnerClient {
  readonly #config: RunnerConfig;
  constructor(config: RunnerConfig) {
    this.#config = config;
  }
  async inspect(id: string): Promise<RunnerStatus> {
    const result = await this.#call(id);
    if ("files" in result) throw offline();
    return result;
  }
  async apply(id: string, command: RunnerCommand) {
    return this.#call(id, command);
  }
  async #call(
    id: string,
    command?: RunnerCommand,
  ): Promise<RunnerStatus | { files: ExternalChange[] }> {
    try {
      const response = await fetch(
        this.#config.runnerUrl + "/v1/workspaces/" + id,
        {
          method: command ? "POST" : "GET",
          redirect: "error",
          signal: AbortSignal.timeout(command ? 35_000 : 4_000),
          headers: {
            Authorization: "Bearer " + this.#config.token,
            "Content-Type": "application/json",
          },
          body: command ? JSON.stringify(command) : undefined,
        },
      );
      const value: unknown = await response.json();
      if (response.ok) return runnerStatusSchema.parse(value);
      if (response.status === 409) {
        const result = runnerConflictSchema.safeParse(value);
        if (!result.success) throw stale();
        return { files: result.data.files };
      }
      if (response.status === 507) throw tooLarge();
      if (response.status === 400)
        throw new RuntimeError(
          422,
          "INVALID_STATE",
          "请检查运行目录中的文件类型、路径和 UTF-8 编码，再重新同步。",
        );
      throw offline();
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      throw offline();
    }
  }
}
