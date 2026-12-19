import { randomBytes } from "node:crypto";
import {
  createServer,
  request as requestUpstream,
  STATUS_CODES,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";

interface PreviewOptions {
  appOrigin: string;
  port: number;
  resolve: (workspaceId: string, sessionHash: Buffer) => Promise<number | null>;
}

interface Grant {
  workspaceId: string;
  sessionHash: Buffer;
  expires: number;
}

const exchange = "/_weforge/preview";
const cookie = "weforge_preview";
const lifetime = 300_000;
const workspacePattern =
  /^w-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.localhost$/;
const requestHeaders = [
  "accept",
  "accept-encoding",
  "accept-language",
  "content-type",
  "content-length",
  "range",
  "if-range",
  "if-modified-since",
  "if-none-match",
];
const responseHeaders = [
  "content-type",
  "content-encoding",
  "content-language",
  "content-length",
  "content-range",
  "accept-ranges",
  "last-modified",
  "etag",
];
const webSocketHeaders = ["sec-websocket-protocol", "sec-websocket-extensions"];

function select(message: IncomingMessage, names: string[]) {
  const values: Record<string, string> = {};
  for (const name of names) {
    const value = message.headers[name];
    if (typeof value === "string") values[name] = value;
  }
  return values;
}

function fail(res: ServerResponse, status: number) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    Connection: "close",
  });
  res.end(
    status === 502
      ? "项目服务尚未监听预览端口，请在工作区终端启动项目后重试。"
      : status === 503
        ? "运行环境暂不可用，请检查工作区和 Runner 状态后重试。"
        : "预览权限已失效或工作区尚未启动，请回到工作区检查后重新打开。",
  );
}

function reject(socket: Duplex, status: number) {
  if (!socket.destroyed)
    socket.end(
      `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
}

// Only opaque, random handles cross the browser boundary. Session hashes stay local.
function handle() {
  return randomBytes(32).toString("base64url");
}

export function createPreviewGateway({
  appOrigin,
  port,
  resolve,
}: PreviewOptions) {
  const platform = new URL(appOrigin);
  if (
    appOrigin !== platform.origin ||
    platform.protocol !== "http:" ||
    platform.hostname !== "127.0.0.1"
  )
    throw new Error(
      "Local preview requires APP_ORIGIN to use http://127.0.0.1",
    );
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("Invalid preview port");

  const tickets = new Map<string, Grant>();
  const sessions = new Map<string, Grant>();
  const clients = new Set<Duplex>();
  let closed = false;
  const server = createServer(
    { headersTimeout: 10_000, requestTimeout: 60_000 },
    (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
      res.setHeader("X-Content-Type-Options", "nosniff");
      void http(req, res).catch(() => fail(res, 503));
    },
  );
  server.on("connection", (socket) => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
  });
  server.on("connect", (_req, socket) => reject(socket, 405));
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    void upgrade(req, socket, head).catch(() => reject(socket, 503));
  });
  const sweep = setInterval(() => {
    for (const store of [tickets, sessions]) {
      for (const [id, grant] of store)
        if (grant.expires <= Date.now()) store.delete(id);
    }
  }, 30_000).unref();

  function gatewayPort() {
    const address = server.address();
    return port || (address && typeof address !== "string" ? address.port : 0);
  }

  function issue(workspaceId: string, sessionHash: Buffer) {
    const hostname = `w-${workspaceId.toLowerCase()}.localhost`;
    if (
      closed ||
      !gatewayPort() ||
      !workspacePattern.test(hostname) ||
      !sessionHash.length
    )
      throw new Error("Preview unavailable");
    if (tickets.size + sessions.size >= 4096) throw new Error("Preview busy");
    const ticket = handle();
    tickets.set(ticket, {
      workspaceId: workspaceId.toLowerCase(),
      sessionHash: Buffer.from(sessionHash),
      expires: Date.now() + 30_000,
    });
    return {
      url: new URL(`http://${hostname}:${gatewayPort()}${exchange}`).href,
      ticket,
    };
  }

  function workspace(req: IncomingMessage) {
    const host = req.headers.host ?? "";
    const [hostname] = host.split(":");
    const expected =
      gatewayPort() === 80 ? hostname : `${hostname}:${gatewayPort()}`;
    const path = req.url ?? "";
    if (
      closed ||
      req.headersDistinct.host?.length !== 1 ||
      host !== expected ||
      !path.startsWith("/") ||
      path.startsWith("//") ||
      path.includes("\\")
    )
      return;
    return workspacePattern.exec(hostname)?.[1];
  }

  function session(req: IncomingMessage, workspaceId: string) {
    const fields = req.headers.cookie
      ?.split(/;\s*/)
      .filter((value) => value.startsWith(cookie + "="));
    if (fields?.length !== 1) return;
    const grant = sessions.get(fields[0].slice(cookie.length + 1));
    if (grant?.workspaceId === workspaceId && grant.expires > Date.now())
      return grant;
  }

  async function target(grant: Grant) {
    if (closed || grant.expires <= Date.now()) return null;
    const resolved = await resolve(grant.workspaceId, grant.sessionHash);
    // A denied session must stay denied even if the user later rejoins.
    if (resolved === null) {
      grant.expires = 0;
      return null;
    }
    if (closed || grant.expires <= Date.now()) return null;
    if (
      !Number.isInteger(resolved) ||
      resolved < 1 ||
      resolved > 65535 ||
      resolved === gatewayPort() ||
      resolved === Number(platform.port || 80)
    )
      throw new Error("No registered preview port");
    return resolved;
  }

  // Also cover long-lived streaming HTTP responses and idle WebSockets.
  function watch(
    stream: ServerResponse | Duplex,
    grant: Grant,
    registered: number,
  ) {
    let checking = false;
    const deadline = setTimeout(
      () => stream.destroy(),
      Math.max(0, grant.expires - Date.now()),
    ).unref();
    const timer = setInterval(async () => {
      if (checking) return stream.destroy();
      checking = true;
      try {
        if ((await target(grant)) !== registered) stream.destroy();
      } catch {
        stream.destroy();
      } finally {
        checking = false;
      }
    }, 5_000).unref();
    stream.once("close", () => {
      clearTimeout(deadline);
      clearInterval(timer);
    });
  }

  async function redeem(
    req: IncomingMessage,
    res: ServerResponse,
    workspaceId: string,
  ) {
    if (
      req.method !== "POST" ||
      req.url !== exchange ||
      req.headers.origin !== appOrigin ||
      req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !==
        "application/x-www-form-urlencoded"
    )
      return fail(res, 403);
    let form = "";
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (form.length + chunk.length > 128) return fail(res, 413);
      form += chunk.toString("utf8");
    }
    const ticket = /^ticket=([A-Za-z0-9_-]{43})$/.exec(form)?.[1];
    const grant = ticket && tickets.get(ticket);
    if (!ticket || !grant || grant.workspaceId !== workspaceId)
      return fail(res, 403);
    // Consume synchronously before the first database call to exclude concurrent reuse.
    tickets.delete(ticket);
    if (!(await target(grant))) return fail(res, 403);
    if (res.destroyed) return;
    const key = handle();
    sessions.set(key, { ...grant, expires: Date.now() + lifetime });
    res.writeHead(303, {
      Location: "/",
      "Set-Cookie": `${cookie}=${key}; Path=/; Max-Age=${lifetime / 1000}; HttpOnly; SameSite=Lax`,
    });
    res.end();
  }

  async function http(req: IncomingMessage, res: ServerResponse) {
    const workspaceId = workspace(req);
    if (!workspaceId) return fail(res, 403);
    if (req.url?.split("?", 1)[0] === exchange)
      return redeem(req, res, workspaceId);
    const origin = req.headers.origin;
    const site = req.headers["sec-fetch-site"];
    const safe = req.method === "GET" || req.method === "HEAD";
    const navigation =
      safe &&
      req.headers["sec-fetch-mode"] === "navigate" &&
      req.headers["sec-fetch-dest"] === "document";
    if (
      ((!safe || origin !== undefined) &&
        origin !== `http://${req.headers.host}`) ||
      (site && site !== "same-origin" && site !== "none" && !navigation) ||
      req.headers["service-worker"] ||
      req.headers["sec-fetch-dest"] === "serviceworker"
    )
      return fail(res, 403);
    const grant = session(req, workspaceId);
    const registered = grant && (await target(grant));
    if (!grant || !registered) return fail(res, 403);
    if (res.destroyed) return;
    watch(res, grant, registered);
    const local = `http://127.0.0.1:${registered}`;
    const proxy = requestUpstream(
      {
        hostname: "127.0.0.1",
        port: registered,
        path: req.url,
        method: req.method,
        agent: false,
        headers: {
          ...select(req, requestHeaders),
          ...(origin && { Origin: local }),
        },
      },
      (upstream) => {
        proxy.setTimeout(0);
        const headers = select(upstream, responseHeaders);
        if (upstream.headers.location) {
          try {
            const location = new URL(
              upstream.headers.location,
              local + req.url,
            );
            if (location.origin !== local || location.pathname.startsWith("//"))
              throw new Error();
            headers.location =
              location.pathname + location.search + location.hash;
          } catch {
            upstream.destroy();
            return fail(res, 502);
          }
        }
        res.writeHead(upstream.statusCode ?? 502, headers);
        upstream.on("error", () => res.destroy());
        upstream.pipe(res);
      },
    );
    proxy.setTimeout(10_000, () => proxy.destroy());
    proxy.on("error", () => fail(res, 502));
    res.once("close", () => proxy.destroy());
    req.pipe(proxy);
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const workspaceId = workspace(req);
    const key = req.headers["sec-websocket-key"];
    if (
      !workspaceId ||
      req.url?.split("?", 1)[0] === exchange ||
      req.method !== "GET" ||
      req.headers.upgrade?.toLowerCase() !== "websocket" ||
      req.headers.origin !== `http://${req.headers.host}` ||
      req.headers["sec-websocket-version"] !== "13" ||
      !key ||
      !/^[a-zA-Z0-9+/]{22}==$/.test(key)
    )
      return reject(socket, 403);
    const grant = session(req, workspaceId);
    const registered = grant && (await target(grant));
    if (!grant || !registered) return reject(socket, 403);
    if (socket.destroyed) return;
    watch(socket, grant, registered);
    const proxy = requestUpstream({
      hostname: "127.0.0.1",
      port: registered,
      path: req.url,
      agent: false,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        Origin: `http://127.0.0.1:${registered}`,
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
        ...select(req, webSocketHeaders),
      },
    });
    proxy.setTimeout(10_000, () => proxy.destroy());
    proxy.once("error", () => reject(socket, 502));
    proxy.once("response", (response) => {
      response.destroy();
      reject(socket, 502);
    });
    socket.once("close", () => proxy.destroy());
    proxy.once("upgrade", (response, peer, initial) => {
      if (
        socket.destroyed ||
        response.statusCode !== 101 ||
        response.headers.upgrade?.toLowerCase() !== "websocket" ||
        !response.headers["sec-websocket-accept"]
      ) {
        peer.destroy();
        return reject(socket, 502);
      }
      peer.setTimeout(0);
      peer.on("error", () => socket.destroy());
      peer.once("close", () => socket.destroy());
      socket.once("close", () => peer.destroy());
      const fields = select(response, [
        "sec-websocket-accept",
        ...webSocketHeaders,
      ]);
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
          Object.entries(fields)
            .map(([name, value]) => `${name}: ${value}\r\n`)
            .join("") +
          "\r\n",
      );
      if (initial.length) socket.write(initial);
      if (head.length) peer.write(head);
      socket.pipe(peer).pipe(socket);
    });
    proxy.end();
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(sweep);
    tickets.clear();
    sessions.clear();
    server.close();
    for (const socket of clients) socket.destroy();
  }
  return { server, issue, close };
}
