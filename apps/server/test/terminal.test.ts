import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once, on } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { test, type TestContext } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { tokenHash } from "../src/auth/store.ts";
import { attachTerminal, isTerminalPath } from "../src/runtime/terminal.ts";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function fixture(t: TestContext) {
  const workspaceId = randomUUID();
  const token = randomBytes(32).toString("hex");
  const credential = randomBytes(32).toString("hex");
  const hash = tokenHash(credential);
  const api = createServer();
  const runner = createServer();
  const runnerUrl = await listen(runner);
  const origin = await listen(api);
  const path = `/api/v1/workspaces/${workspaceId}/runtime/terminal`;
  const requests: IncomingMessage[] = [];
  const inputs: string[] = [];
  const upstreams = new WebSocketServer({ noServer: true });
  const controls = {
    role: "editor" as "owner" | "editor" | "viewer" | null,
    failure: false,
    checks: 0,
    status: 0,
    pause: undefined as Promise<void> | undefined,
  };
  runner.on("upgrade", (req, socket, head) => {
    requests.push(req);
    socket.on("error", () => socket.destroy());
    if (controls.status) {
      socket.end(
        `HTTP/1.1 ${controls.status} unavailable\r\nConnection: close\r\nLocation: ${runnerUrl}/redirect\r\n\r\nprivate`,
      );
      return;
    }
    upstreams.handleUpgrade(req, socket, head, (shell) => {
      shell.on("error", () => shell.terminate());
      shell.on("message", (data) => inputs.push(data.toString()));
      upstreams.emit("connection", shell, req);
    });
  });
  const close = attachTerminal(api, {
    runnerUrl,
    token,
    origin,
    async authorize(id, sessionHash) {
      controls.checks++;
      await controls.pause;
      if (controls.failure) throw Error("database down");
      return id === workspaceId && sessionHash.equals(hash)
        ? controls.role
        : null;
    },
  });
  function connect(
    options: {
      url?: string;
      from?: string;
      cookie?: string;
      autoPong?: boolean;
    } = {},
  ) {
    const client = new WebSocket(
      origin.replace("http:", "ws:") + (options.url ?? path),
      {
        origin: options.from ?? origin,
        autoPong: options.autoPong ?? true,
        headers: {
          Cookie: options.cookie ?? `weforge_session=${credential}; other=data`,
          Authorization: "Bearer client",
          "X-Forwarded-Host": "private",
        },
        handshakeTimeout: 3_000,
      },
    );
    client.on("error", () => {});
    t.after(() => client.terminate());
    return client;
  }
  async function pair(options: Parameters<typeof connect>[0] = {}) {
    const connected = once(upstreams, "connection");
    const client = connect(options);
    await once(client, "open");
    const [shell] = await connected;
    return { client, shell: shell as WebSocket };
  }
  t.after(() => {
    close();
    for (const ws of upstreams.clients) ws.terminate();
    upstreams.close();
    api.close();
    runner.close();
  });
  return {
    api,
    origin,
    path,
    token,
    credential,
    workspaceId,
    controls,
    requests,
    inputs,
    connect,
    pair,
    close,
  };
}

test("terminal routes accept only a workspace UUID and the exact terminal path", async (t) => {
  const { path, workspaceId, connect, requests, api } = await fixture(t);
  assert.ok(isTerminalPath(path));
  assert.ok(
    isTerminalPath(path.replace(workspaceId, workspaceId.toUpperCase())),
  );
  for (const url of [
    path + "/",
    path + "?container=other",
    path + "/x",
    path.replace(workspaceId, "container-id"),
    path.replace("api", "API"),
  ]) {
    assert.equal(isTerminalPath(url), false);
    const [error] = await once(connect({ url }), "error");
    assert.match(error.message, /404/);
  }
  api.on("upgrade", (req, socket) => {
    if (req.url === "/other")
      socket.end("HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n");
  });
  const [error] = await once(connect({ url: "/other" }), "error");
  assert.match(error.message, /410/);
  assert.equal(requests.length, 0);
});

test("handshake authorizes exact origin, session and workspace before contacting Runner", async (t) => {
  const { origin, credential, workspaceId, path, connect, controls, requests } =
    await fixture(t);
  for (const params of [
    { from: origin + ".invalid" },
    { from: "null" },
    { from: "" },
    { cookie: "other=invalid" },
    { cookie: `weforge_session=${credential}; weforge_session=${credential}` },
    { cookie: `weforge_session=${randomBytes(32).toString("hex")}` },
    { url: path.replace(workspaceId, randomUUID()) },
  ]) {
    const [error] = await once(connect(params), "error");
    assert.match(error.message, /403/);
  }
  for (const role of ["viewer", null] as const) {
    controls.role = role;
    const [error] = await once(connect(), "error");
    assert.match(error.message, /403/);
  }
  controls.failure = true;
  const [error] = await once(connect(), "error");
  assert.match(error.message, /503/);
  assert.equal(requests.length, 0);
});

test(
  "editor input and resize keep their order during startup and exit follows output",
  { timeout: 8_000 },
  async (t) => {
    const { connect, token, workspaceId, requests, inputs, controls } =
      await fixture(t);
    const client = connect();
    const messages = on(client, "message", {
      signal: t.signal,
      close: ["close"],
    });
    await once(client, "open");
    const frames = [
      { type: "resize", cols: 1000, rows: 500 },
      { type: "input", data: "你好\r" },
      { type: "resize", cols: 1, rows: 1 },
    ];
    for (const frame of frames) client.send(JSON.stringify(frame));
    await t.waitFor(() => assert.equal(inputs.length, frames.length));
    assert.deepEqual(
      inputs.map((frame) => JSON.parse(frame)),
      frames,
    );
    assert.ok(controls.checks >= 2);
    assert.equal(requests.length, 1);
    const req = requests[0];
    assert.equal(req.url, `/v1/workspaces/${workspaceId}/terminal`);
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    for (const header of [
      "cookie",
      "origin",
      "x-forwarded-host",
      "sec-websocket-protocol",
    ])
      assert.equal(req.headers[header], undefined);
    await messages.return?.();
  },
);

test(
  "owner receives only terminal output and a clean exit with the real process code",
  { timeout: 8_000 },
  async (t) => {
    const { controls, pair } = await fixture(t);
    controls.role = "owner";
    const { client, shell } = await pair();
    const output = { type: "output", data: "\u001b[0m测试\n" };
    const exit = { type: "exit", code: 137 };
    const events: string[] = [];
    client.on("message", (data) => events.push(data.toString()));
    const closed = once(client, "close");
    const released = once(shell, "close");
    shell.send(JSON.stringify({ ...output, secret: "filtered" }));
    shell.send(JSON.stringify(exit));
    const [code] = await closed;
    await released;
    assert.equal(code, 1000);
    assert.deepEqual(
      events.map((frame) => JSON.parse(frame)),
      [output, exit],
    );
  },
);

test(
  "malformed, binary and excessive inputs and invalid dimensions never reach a shell",
  { timeout: 8_000 },
  async (t) => {
    const { pair, inputs } = await fixture(t);
    for (const frame of [
      "not-json",
      "null",
      "[]",
      JSON.stringify({ type: "exit", code: 0 }),
      JSON.stringify({ type: "input", data: 7 }),
      JSON.stringify({ type: "input", data: "x", container: "elsewhere" }),
      ...[
        [0, 24],
        [80, 0],
        [1001, 24],
        [80, 501],
        [1.5, 2],
        ["1", 2],
      ].map(([cols, rows]) => JSON.stringify({ type: "resize", cols, rows })),
      Buffer.from("data"),
      "x".repeat(65537),
    ]) {
      const { client, shell } = await pair();
      const closed = once(client, "close");
      const released = once(shell, "close");
      client.send(frame);
      const [code] = await closed;
      assert.equal(
        code,
        Buffer.isBuffer(frame) ? 1003 : frame.length > 65536 ? 1009 : 1008,
      );
      await released;
    }
    assert.deepEqual(inputs, []);
  },
);

test(
  "access is checked before forwarding input and during an idle connection",
  { timeout: 8_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { pair, controls, inputs } = await fixture(t);
    for (const reason of ["input", "idle", "unavailable"]) {
      controls.role = "editor";
      const { client, shell } = await pair();
      const closed = once(client, "close");
      const released = once(shell, "close");
      if (reason === "unavailable") controls.failure = true;
      else controls.role = "viewer";
      if (reason === "input")
        client.send(JSON.stringify({ type: "input", data: "x" }));
      else t.mock.timers.tick(5000);
      const [code] = await closed;
      assert.equal(code, reason === "unavailable" ? 1011 : 1008);
      await released;
    }
    assert.deepEqual(inputs, []);
  },
);

test(
  "an authorization stall cannot accumulate unbounded paste input",
  { timeout: 8_000 },
  async (t) => {
    const { pair, controls, inputs } = await fixture(t);
    const { client, shell } = await pair();
    const pending = Promise.withResolvers<void>();
    controls.pause = pending.promise;
    const closed = once(client, "close");
    const released = once(shell, "close");
    const frame = JSON.stringify({
      type: "input",
      data: "x".repeat(60 * 1024),
    });
    for (let i = 0; i < 5; i++) client.send(frame);
    const [code] = await closed;
    pending.resolve();
    await released;
    assert.equal(code, 1013);
    assert.deepEqual(inputs, []);
  },
);

test(
  "malformed Runner output, stopped workspaces and redirects do not disclose backend details",
  { timeout: 8000 },
  async (t) => {
    const { controls, connect, requests, pair } = await fixture(t);
    for (const frame of [
      "{",
      JSON.stringify({ type: "exit", code: -1 }),
      Buffer.from("x"),
    ]) {
      const { client, shell } = await pair();
      const closed = once(client, "close");
      shell.send(frame);
      assert.equal((await closed)[0], 1011);
    }
    for (const status of [400, 503, 507, 302]) {
      controls.status = status;
      const count = requests.length;
      const [code, reason] = await once(connect(), "close");
      assert.equal(code, status === 507 ? 1013 : 1011);
      assert.doesNotMatch(reason.toString(), /private|127\.0\.0\.1/);
      assert.equal(requests.length, count + 1);
    }
  },
);

test(
  "browser close, workspace stop and API shutdown each release both connections",
  { timeout: 8_000 },
  async (t) => {
    const { pair, close } = await fixture(t);
    for (const side of ["browser", "runner", "api"]) {
      const { client, shell } = await pair();
      const closed = once(client, "close");
      const released = once(shell, "close");
      if (side === "browser") client.close();
      if (side === "runner") shell.terminate();
      if (side === "api") close();
      const [code] = await closed;
      if (side === "runner") assert.equal(code, 1011);
      await released;
    }
  },
);

test(
  "shutdown during a pending authorization cannot start a terminal later",
  { timeout: 8_000 },
  async (t) => {
    const { connect, close, requests, controls } = await fixture(t);
    const pause = Promise.withResolvers<void>();
    controls.pause = pause.promise;
    const client = connect();
    const closed = new Promise<void>((resolve) =>
      client.once("close", () => resolve()),
    );
    await t.waitFor(() => assert.equal(controls.checks, 1));
    close();
    pause.resolve();
    await closed;
    assert.equal(requests.length, 0);
  },
);

test(
  "missed heartbeats close a stranded shell",
  { timeout: 8_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { pair } = await fixture(t);
    const { client, shell } = await pair({ autoPong: false });
    // The test server can accept before the bridge observes its open event.
    // Wait for a complete round trip before advancing the synthetic clock.
    const ready = once(client, "message");
    shell.send(JSON.stringify({ type: "output", data: "ready" }));
    await ready;
    const ping = once(client, "ping");
    t.mock.timers.tick(20_000);
    await ping;
    const closed = once(client, "close");
    const released = once(shell, "close");
    t.mock.timers.tick(20_000);
    assert.equal((await closed)[0], 1011);
    await released;
  },
);
