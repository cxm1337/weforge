import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  request,
  type IncomingMessage,
  type Server,
} from "node:http";
import { test, type TestContext } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { createPreviewGateway } from "../src/runtime/preview.ts";

const appOrigin = "http://127.0.0.1:5173";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

async function fixture(t: TestContext) {
  const calls: IncomingMessage[] = [];
  const project = createServer((req, res) => {
    calls.push(req);
    res.setHeader("Set-Cookie", "project=fake; Path=/");
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (req.url === "/outside") {
      res.writeHead(302, { Location: appOrigin });
      res.end();
      return;
    }
    if (req.url === "/redirect") {
      res.writeHead(302, { Location: "/next?x=1" });
      res.end();
      return;
    }
    res.setHeader("Content-Type", "text/plain");
    if (req.url === "/events") {
      res.write("connected");
      return;
    }
    if (req.method === "POST") req.pipe(res);
    else res.end(req.url);
  });
  const wss = new WebSocketServer({ server: project });
  wss.on("headers", (values) => values.push("Set-Cookie: project=bad"));
  wss.on("connection", (client, req) => {
    calls.push(req);
    client.on("error", () => client.terminate());
    client.on("message", (data, binary) => client.send(data, { binary }));
    client.send("ready");
  });
  const registered = await listen(project);
  const workspaceId = randomUUID();
  const hash = randomBytes(32);
  const access = {
    port: registered as number | null,
    offline: false,
    checks: 0,
  };
  const preview = createPreviewGateway({
    appOrigin,
    port: 0,
    async resolve(id, sessionHash) {
      access.checks++;
      if (access.offline) throw new Error("Runner unavailable");
      return id === workspaceId && sessionHash.equals(hash)
        ? access.port
        : null;
    },
  });
  t.after(() => {
    preview.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    project.close();
  });
  const port = await listen(preview.server);
  const host = `w-${workspaceId}.localhost:${port}`;
  const origin = `http://${host}`;
  const issue = () => preview.issue(workspaceId, hash);
  function call(
    path: string,
    headers: Record<string, string> = {},
    body?: string,
  ) {
    return new Promise<{
      status: number;
      headers: IncomingMessage["headers"];
      body: string;
    }>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path,
          headers: { Host: host, ...headers },
          method: body === undefined ? "GET" : "POST",
          agent: false,
          signal: AbortSignal.timeout(3000),
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (text += chunk));
          res.on("error", reject);
          res.on("end", () =>
            resolve({
              status: res.statusCode!,
              headers: res.headers,
              body: text,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }
  async function redeem(
    ticket: string,
    overrides: Record<string, string> = {},
  ) {
    return call(
      "/_weforge/preview",
      {
        Origin: appOrigin,
        "Content-Type": "application/x-www-form-urlencoded",
        ...overrides,
      },
      new URLSearchParams({ ticket }).toString(),
    );
  }
  async function grant() {
    const response = await redeem(issue().ticket);
    assert.equal(response.status, 303);
    return response.headers["set-cookie"]![0].split(";")[0];
  }
  function socket(cookie: string, from = origin, targetHost = host) {
    const client = new WebSocket(
      `ws://127.0.0.1:${port}/hmr?module=1`,
      "vite-hmr",
      {
        origin: from,
        headers: {
          Host: targetHost,
          Cookie: cookie,
          Authorization: "Bearer private",
          "X-Forwarded-Host": "untrusted",
        },
        handshakeTimeout: 3000,
      },
    );
    t.after(() => client.terminate());
    return client;
  }
  return {
    project,
    registered,
    workspaceId,
    hash,
    access,
    preview,
    host,
    port,
    origin,
    calls,
    issue,
    call,
    redeem,
    grant,
    socket,
  };
}

test("preview requires a separate loopback site", () => {
  for (const origin of [
    "http://localhost:5173",
    "http://w-project.localhost",
    "https://example.org",
    "http://127.0.0.1:3000/path",
  ])
    assert.throws(
      () =>
        createPreviewGateway({
          appOrigin: origin,
          port: 5000,
          resolve: async () => null,
        }),
      /APP_ORIGIN/,
    );
});

test("form ticket binds the workspace, platform origin and member, and can be consumed only once", async (t) => {
  const {
    preview,
    port,
    host,
    issue,
    call,
    redeem,
    calls,
    access,
    workspaceId,
  } = await fixture(t);
  const { url, ticket } = issue();
  assert.equal(url, `http://${host}/_weforge/preview`);
  assert.ok(!url.includes(ticket));
  assert.equal((await call("/")).status, 403);
  assert.equal((await call(`/_weforge/preview?ticket=${ticket}`)).status, 403);
  assert.equal(
    (await redeem(ticket, { Origin: "http://other.localhost" })).status,
    403,
  );
  assert.equal(
    (await redeem(ticket, { Host: `w-${randomUUID()}.localhost:${port}` }))
      .status,
    403,
  );
  assert.equal(
    (await redeem(ticket, { "Content-Type": "text/plain" })).status,
    403,
  );
  assert.equal((await redeem("x".repeat(150))).status, 413);
  assert.equal(access.checks, 0);
  const pair = await Promise.all([redeem(ticket), redeem(ticket)]);
  assert.deepEqual(pair.map((r) => r.status).sort(), [303, 403]);
  const ok = pair.find((r) => r.status === 303)!;
  assert.equal(ok.headers.location, "/");
  const cookie = ok.headers["set-cookie"]![0];
  assert.match(cookie, /Path=\/; Max-Age=300; HttpOnly; SameSite=Lax/);
  assert.doesNotMatch(cookie, /Domain=/i);
  assert.ok(!cookie.includes(ticket));
  assert.equal(
    (await redeem(preview.issue(workspaceId, randomBytes(32)).ticket)).status,
    403,
  );
  assert.equal(calls.length, 0);
});

test("HTTP forwards only workspace resources, strips identity and checks authorization for every request", async (t) => {
  const { call, grant, host, port, registered, origin, calls, access } =
    await fixture(t);
  const Cookie = await grant();
  const headers = {
    Cookie: `weforge_session=private; ${Cookie}`,
    Authorization: "Bearer private",
    "X-Forwarded-For": "10.1.1.1",
    "X-User": "private",
    Referer: appOrigin,
    "Sec-Fetch-Site": "same-origin",
  };
  const resource = "/assets/app.js?rev=4&port=1&target=http://example.org";
  const res = await call(resource, headers);
  assert.equal(res.status, 200);
  assert.equal(res.body, resource);
  assert.equal(res.headers["content-type"], "text/plain");
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["set-cookie"], undefined);
  assert.equal(res.headers["access-control-allow-origin"], undefined);
  assert.equal(calls[0].headers.host, `127.0.0.1:${registered}`);
  for (const key of [
    "authorization",
    "cookie",
    "x-forwarded-for",
    "x-user",
    "referer",
  ])
    assert.equal(calls[0].headers[key], undefined);
  assert.equal(
    (await call("/api", { Cookie, Origin: origin }, "data")).body,
    "data",
  );
  assert.equal(
    (await call("/redirect", { Cookie })).headers.location,
    "/next?x=1",
  );
  assert.equal((await call("/outside", { Cookie })).status, 502);
  assert.equal(access.checks, 5);
  for (const bad of [
    "http://example.org/",
    "//example.org/",
    "/\\example.org/",
  ])
    assert.equal((await call(bad, { Cookie })).status, 403);
  for (const Host of [
    `w-${randomUUID()}.localhost:${port}`,
    `127.0.0.1:${port}`,
    host + ".example.org",
    host.replace(String(port), "1"),
  ])
    assert.equal((await call("/", { Cookie, Host })).status, 403);
  assert.equal(
    (await call("/", { Cookie, Origin: appOrigin }, "test")).status,
    403,
  );
  assert.equal(
    (await call("/", { Cookie, "Sec-Fetch-Site": "cross-site" })).status,
    403,
  );
  assert.equal(
    (await call("/sw.js", { Cookie, "Service-Worker": "script" })).status,
    403,
  );
  access.port = null;
  assert.equal((await call("/", { Cookie })).status, 403);
  access.port = registered;
  assert.equal((await call("/", { Cookie })).status, 403);
  assert.equal(calls.length, 4);
});

test(
  "a streaming response closes at both ends when membership is revoked",
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { grant, port, host, calls, access } = await fixture(t);
    const req = request({
      hostname: "127.0.0.1",
      port,
      path: "/events",
      headers: { Host: host, Cookie: await grant() },
      agent: false,
    });
    req.end();
    const [response] = await once(req, "response");
    await once(response, "data");
    const aborted = once(response, "aborted");
    const disconnected = once(calls[0].socket, "close");
    access.port = null;
    t.mock.timers.tick(5000);
    await Promise.all([aborted, disconnected]);
  },
);

test("expired tickets and preview sessions are denied", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { issue, redeem, grant, call } = await fixture(t);
  const { ticket } = issue();
  t.mock.timers.tick(30_000);
  assert.equal((await redeem(ticket)).status, 403);
  const Cookie = await grant();
  assert.equal((await call("/", { Cookie })).status, 200);
  t.mock.timers.tick(300_000);
  assert.equal((await call("/", { Cookie })).status, 403);
});

test("runner faults, invalid registrations and a stopped preview service fail closed", async (t) => {
  const { port, project, call, grant, access, registered } = await fixture(t);
  const Cookie = await grant();
  access.offline = true;
  const offline = await call("/", { Cookie });
  assert.equal(offline.status, 503);
  assert.match(offline.body, /Runner/);
  access.offline = false;
  for (const invalid of [-1, 0, 65536, 1.5, port, 5173]) {
    access.port = invalid;
    assert.equal((await call("/", { Cookie })).status, 503);
  }
  access.port = registered;
  await new Promise<void>((resolve) => project.close(() => resolve()));
  const stopped = await call("/", { Cookie });
  assert.equal(stopped.status, 502);
  assert.match(stopped.body, /启动项目/);
});

test(
  "WebSocket HMR preserves protocol and frames but never forwards cookies or authorization",
  { timeout: 8_000 },
  async (t) => {
    const { grant, socket, calls, preview } = await fixture(t);
    const cookie = await grant();
    const ws = socket(cookie);
    const response = once(ws, "upgrade");
    const initial = once(ws, "message");
    assert.equal((await response)[0].headers["set-cookie"], undefined);
    assert.equal((await initial)[0].toString(), "ready");
    assert.equal(ws.protocol, "vite-hmr");
    assert.equal(calls[0].url, "/hmr?module=1");
    for (const key of ["cookie", "authorization", "x-forwarded-host"])
      assert.equal(calls[0].headers[key], undefined);
    const frame = once(ws, "message");
    ws.send(Buffer.from([0, 5, 9]));
    const [data, binary] = await frame;
    assert.ok(binary);
    assert.deepEqual(data, Buffer.from([0, 5, 9]));
    const closed = once(ws, "close");
    preview.close();
    await closed;
    assert.equal(preview.server.listening, false);
  },
);

test(
  "WebSocket upgrades deny a foreign origin, absent credentials and revoked roles",
  { timeout: 8_000 },
  async (t) => {
    const { socket, grant, access, calls, port } = await fixture(t);
    const cookie = await grant();
    const other = `w-${randomUUID()}.localhost:${port}`;
    const failures = await Promise.all([
      once(socket(cookie, appOrigin), "error"),
      once(socket("invalid"), "error"),
      once(socket(cookie, `http://${other}`, other), "error"),
    ]);
    for (const [error] of failures) {
      assert.match(error.message, /403/);
    }
    access.port = null;
    const [error] = await once(socket(cookie), "error");
    assert.match(error.message, /403/);
    assert.equal(calls.length, 0);
  },
);

for (const reason of [
  "revocation",
  "reassignment",
  "expiration",
  "runner outage",
]) {
  test(
    `an open WebSocket disconnects on ${reason}`,
    { timeout: 8_000 },
    async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
      const { socket, grant, access } = await fixture(t);
      const ws = socket(await grant());
      await once(ws, "message");
      const closed = once(ws, "close");
      if (reason === "revocation") access.port = null;
      if (reason === "reassignment") access.port = 5432;
      if (reason === "runner outage") access.offline = true;
      if (reason === "expiration") t.mock.timers.setTime(Date.now() + 300_000);
      t.mock.timers.tick(5_000);
      await closed;
    },
  );
}
