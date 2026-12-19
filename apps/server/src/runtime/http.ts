import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Pool } from "pg";
import { runtimeCommandSchema } from "@weforge/protocol/runtime";
import { sessionToken, tokenHash } from "../auth/store.ts";
import { roleByHash } from "../collab/access.ts";
import type { DocumentKey } from "../collab/journal.ts";
import { RequestError, readBody, sendJson } from "../http.ts";
import { RuntimeOperations } from "./operations.ts";
import { createPreviewGateway } from "./preview.ts";
import {
  RunnerClient,
  RuntimeError,
  inaccessible,
  readRunnerConfig,
  runtimeStatus,
} from "./runner.ts";
import { attachTerminal, isTerminalPath } from "./terminal.ts";

const route =
  /^\/api\/v1\/workspaces\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/runtime$/i;

interface Options {
  pool: Pool | undefined;
  origin: string | undefined;
  ensureSchema: (pool: Pool) => Promise<void>;
  refresh: (key: DocumentKey) => void;
  workspaceChanged?: (id: string) => void;
  env?: NodeJS.ProcessEnv;
}

export function attachRuntime(
  server: Server,
  {
    pool,
    origin,
    ensureSchema,
    refresh,
    workspaceChanged,
    env = process.env,
  }: Options,
) {
  const config = readRunnerConfig(env);
  const runner = config && new RunnerClient(config);
  const operations =
    pool && runner && new RuntimeOperations(pool, runner, refresh);
  async function authorize(id: string, hash: Buffer) {
    if (!pool) return null;
    await ensureSchema(pool);
    return roleByHash(pool, id, hash);
  }
  const closeTerminal =
    pool && origin && config
      ? attachTerminal(server, { ...config, origin, authorize })
      : undefined;
  const preview =
    pool && runner && origin && origin.startsWith("http://127.0.0.1:")
      ? createPreviewGateway({
          appOrigin: origin,
          port: Number(env.PREVIEW_PORT ?? "5189"),
          async resolve(id, hash) {
            if (!(await authorize(id, hash))) return null;
            const actual = await runner.inspect(id);
            if (actual.state === "stopped" || actual.state === "failed")
              return null;
            if (actual.state !== "running" || !actual.previewPort)
              throw new Error("Workspace unavailable");
            return actual.previewPort;
          },
        })
      : undefined;
  preview?.server.listen(Number(env.PREVIEW_PORT ?? "5189"), "127.0.0.1");

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const match = route.exec(request.url ?? "");
    if (!match) return false;
    const id = match[1].toLowerCase();
    const started = performance.now();
    let requestId: string = randomUUID();
    let action = "status";
    response.setHeader("X-Request-Id", requestId);
    try {
      const write = request.method === "POST";
      if (!write && request.method !== "GET") {
        response.setHeader("Allow", "GET, POST");
        throw new RequestError(405, "METHOD_NOT_ALLOWED");
      }
      if (!pool || !origin) throw new RequestError(503, "UNAVAILABLE");
      if (
        (write || request.headers.origin !== undefined) &&
        request.headers.origin !== origin
      )
        throw inaccessible();
      const session = sessionToken(request.headers.cookie);
      if (!session) throw new RequestError(401, "FORBIDDEN");
      const hash = tokenHash(session);
      const role = await authorize(id, hash);
      if (!role) throw inaccessible();
      if (!write) {
        const info = runner
          ? runtimeStatus(await runner.inspect(id), !!preview)
          : {
              state: "disabled",
              preview: false,
              reason: "本机未启用项目运行。",
            };
        sendJson(response, 200, info);
        return true;
      }
      const parsed = runtimeCommandSchema.safeParse(await readBody(request));
      if (!parsed.success) throw new RequestError(400, "INVALID_STATE");
      const command = parsed.data;
      requestId = command.requestId;
      response.setHeader("X-Request-Id", requestId);
      action = command.action;
      if (role === "viewer" && action !== "preview") throw inaccessible();
      if (!runner || !operations)
        throw new RuntimeError(
          503,
          "UNAVAILABLE",
          "本机未启用项目运行，请先配置 Runner。",
        );
      if (action === "preview") {
        if (!preview)
          throw new RuntimeError(
            503,
            "UNAVAILABLE",
            "当前站点未启用工作区预览。",
          );
        const info = await runner.inspect(id);
        if (info.state !== "running" || !info.previewPort)
          throw new RuntimeError(409, "INVALID_STATE", "请先启动运行环境。");
        sendJson(response, 200, preview.issue(id, hash));
        return true;
      }
      const result = await operations.apply(id, hash, command, !!preview);
      // A member's role may change while waiting for the container.
      if ("copies" in result.body && result.body.copies?.length)
        workspaceChanged?.(id);
      const current = await authorize(id, hash);
      if (!current || current === "viewer") throw inaccessible();
      sendJson(response, result.status, result.body);
    } catch (error) {
      const failure =
        error instanceof RuntimeError
          ? { code: error.code, message: error.message }
          : error instanceof RequestError
            ? { code: error.message }
            : { code: "UNAVAILABLE" };
      const status =
        error instanceof RuntimeError || error instanceof RequestError
          ? error.status
          : 503;
      sendJson(response, status, { ...failure, requestId });
    } finally {
      if (action !== "status" || response.statusCode >= 500) {
        console.info(
          JSON.stringify({
            event: "runtime",
            requestId,
            workspaceId: id,
            action,
            status: response.statusCode,
            elapsedMs: Math.round(performance.now() - started),
          }),
        );
      }
    }
    return true;
  }
  return {
    handle,
    skipUpgrade: (request: IncomingMessage) =>
      !!closeTerminal && isTerminalPath(request.url ?? ""),
    close() {
      closeTerminal?.();
      preview?.close();
    },
  };
}
