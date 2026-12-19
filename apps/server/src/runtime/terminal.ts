import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { sessionToken, tokenHash } from "../auth/store.ts";

interface TerminalOptions {
  origin: string;
  runnerUrl: string;
  token: string;
  authorize: (
    workspaceId: string,
    sessionHash: Buffer,
  ) => Promise<"owner" | "editor" | "viewer" | null>;
}

const route =
  /^\/api\/v1\/workspaces\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/runtime\/terminal$/;
const maxInput = 64 * 1024;
const maxBuffered = 1024 * 1024;
const maxOutput = 16 * 1024 * 1024;

export function isTerminalPath(path: string) {
  return route.test(path);
}

function decode(data: RawData, binary: boolean) {
  if (binary || !Buffer.isBuffer(data)) return;
  try {
    const value: unknown = JSON.parse(data.toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    // Reject malformed frames without recording user input.
  }
}

function dimension(value: unknown, limit: number) {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= limit
  );
}

function input(data: RawData, binary: boolean) {
  const value = decode(data, binary);
  if (!value) return;
  const keys = Object.keys(value).length;
  if (value.type === "input" && keys === 2 && typeof value.data === "string")
    return JSON.stringify({ type: "input", data: value.data });
  if (
    value.type === "resize" &&
    keys === 3 &&
    dimension(value.cols, 1000) &&
    dimension(value.rows, 500)
  )
    return JSON.stringify({
      type: "resize",
      cols: value.cols,
      rows: value.rows,
    });
}

function reject(socket: Duplex, status: number) {
  if (!socket.destroyed)
    socket.end(
      `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
}

export function attachTerminal(server: Server, config: TerminalOptions) {
  const runnerOrigin = new URL(config.runnerUrl);
  if (
    !["http:", "https:"].includes(runnerOrigin.protocol) ||
    runnerOrigin.username ||
    runnerOrigin.password ||
    runnerOrigin.pathname !== "/" ||
    runnerOrigin.search ||
    runnerOrigin.hash
  )
    throw new Error("RUNNER_URL must be an HTTP origin");
  runnerOrigin.protocol = runnerOrigin.protocol === "https:" ? "wss:" : "ws:";
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: maxInput,
    perMessageDeflate: false,
  });
  const pending = new Set<Duplex>();
  let stopping = false;

  async function allowed(workspaceId: string, hash: Buffer) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const role = await Promise.race([
        config.authorize(workspaceId, hash),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Authorization timeout")),
            4000,
          ).unref();
        }),
      ]);
      return role === "owner" || role === "editor";
    } finally {
      clearTimeout(timer);
    }
  }

  function bridge(browser: WebSocket, id: string, hash: Buffer) {
    const runner = new WebSocket(
      new URL(`/v1/workspaces/${id}/terminal`, runnerOrigin),
      {
        headers: { Authorization: `Bearer ${config.token}` },
        followRedirects: false,
        handshakeTimeout: 10_000,
        perMessageDeflate: false,
        // Runner reads 16 KiB at a time; JSON escapes may take six bytes each.
        maxPayload: 128 * 1024,
      },
    );
    let ended = false;
    let browserAlive = true,
      runnerAlive = true;
    let grace: NodeJS.Timeout | undefined;
    const queue: string[] = [];
    let queuedBytes = 0,
      writing = false,
      outputBytes = 0;

    function finish(code: number, reason: string) {
      if (ended) return;
      ended = true;
      queue.length = 0;
      clearInterval(permissions);
      clearInterval(heartbeat);
      runner.terminate();
      if (browser.readyState === WebSocket.OPEN) browser.close(code, reason);
      if (browser.readyState !== WebSocket.CLOSED)
        grace = setTimeout(() => browser.terminate(), 1000).unref();
    }

    async function check() {
      if (ended) return false;
      try {
        if (await allowed(id, hash)) return !ended;
        finish(1008, "Workspace access revoked");
      } catch {
        finish(1011, "Authorization unavailable");
      }
      return false;
    }

    const permissions = setInterval(() => void check(), 5000).unref();
    const heartbeat = setInterval(() => {
      if (!browserAlive || !runnerAlive)
        return finish(1011, "Terminal heartbeat lost");
      if (
        browser.readyState === WebSocket.OPEN &&
        runner.readyState === WebSocket.OPEN
      ) {
        browserAlive = runnerAlive = false;
        browser.ping();
        runner.ping();
      }
    }, 20_000).unref();
    browser.on("pong", () => {
      browserAlive = true;
    });
    runner.on("pong", () => {
      runnerAlive = true;
    });

    // Input arriving during an authorization check belongs to the next batch.
    // A single drain preserves key and resize order without unbounded promises.
    async function drain() {
      if (ended || writing || runner.readyState !== WebSocket.OPEN) return;
      writing = true;
      try {
        while (queue.length) {
          const count = queue.length;
          if (!(await check())) return;
          for (const payload of queue.splice(0, count)) {
            const bytes = Buffer.byteLength(payload);
            queuedBytes -= bytes;
            if (runner.bufferedAmount + bytes > maxBuffered)
              return finish(1013, "Terminal input stalled");
            runner.send(payload);
          }
        }
      } catch {
        finish(1011, "Terminal unavailable");
      } finally {
        writing = false;
      }
    }

    browser.on("message", (data, binary) => {
      if (ended) return;
      const payload = input(data, binary);
      if (!payload)
        return finish(
          binary ? 1003 : 1008,
          "Expected terminal input or resize",
        );
      queuedBytes += Buffer.byteLength(payload);
      if (queue.length >= 256 || queuedBytes > 256 * 1024)
        return finish(1013, "Terminal input queue full");
      queue.push(payload);
      void drain();
    });
    runner.on("open", () => void drain());
    runner.on("message", (data, binary) => {
      if (ended || browser.readyState !== WebSocket.OPEN) return;
      const value = decode(data, binary);
      if (value?.type === "output" && typeof value.data === "string") {
        outputBytes += Buffer.byteLength(value.data);
        if (outputBytes > maxOutput)
          return finish(1009, "Terminal output limit exceeded");
        const payload = JSON.stringify({ type: "output", data: value.data });
        if (browser.bufferedAmount + Buffer.byteLength(payload) > maxBuffered)
          return finish(1013, "Terminal output stalled");
        browser.send(payload);
      } else if (
        value?.type === "exit" &&
        typeof value.code === "number" &&
        Number.isInteger(value.code) &&
        value.code >= 0 &&
        value.code <= 255
      ) {
        browser.send(JSON.stringify({ type: "exit", code: value.code }));
        finish(1000, "Terminal exited");
      } else finish(1011, "Invalid terminal response");
    });
    runner.on("unexpected-response", (_request, response) => {
      response.destroy();
      if (response.statusCode === 507)
        finish(1013, "Terminal capacity reached");
      else
        finish(
          1011,
          response.statusCode === 400
            ? "Workspace is not running"
            : "Terminal unavailable",
        );
    });
    runner.on("error", () => finish(1011, "Terminal unavailable"));
    runner.on("close", () => finish(1011, "Terminal disconnected"));
    browser.on("error", () => finish(1008, "Invalid terminal connection"));
    browser.on("close", () => {
      clearTimeout(grace);
      finish(1000, "Client disconnected");
    });
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const match = route.exec(req.url ?? "");
    // Leave collaboration and any other upgrades to their own handlers.
    if (!match) {
      if (server.listenerCount("upgrade") === 1) reject(socket, 404);
      return;
    }
    socket.on("error", () => socket.destroy());
    if (
      stopping ||
      !config.origin ||
      !config.token ||
      pending.size + wss.clients.size >= 128
    )
      return reject(socket, 503);
    const token = sessionToken(req.headers.cookie);
    if (!token || req.headers.origin !== config.origin)
      return reject(socket, 403);
    const id = match[1].toLowerCase();
    const hash = tokenHash(token);
    pending.add(socket);
    try {
      if (!(await allowed(id, hash))) return reject(socket, 403);
      if (stopping || socket.destroyed) return;
      wss.handleUpgrade(req, socket, head, (browser) =>
        bridge(browser, id, hash),
      );
    } catch {
      reject(socket, 503);
    } finally {
      pending.delete(socket);
    }
  }

  server.on("upgrade", upgrade);
  return () => {
    if (stopping) return;
    stopping = true;
    server.off("upgrade", upgrade);
    for (const socket of pending) socket.destroy();
    for (const browser of wss.clients) browser.terminate();
    wss.close();
  };
}
