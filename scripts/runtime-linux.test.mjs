import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { once, on } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { WebSocket } from "ws";
import * as Y from "yjs";
import { tokenHash } from "../apps/server/src/auth/store.ts";

const binary = process.env.WE_FORGE_RUNNER_BIN;
const channel = process.env.WEFORGE_BROWSER_CHANNEL;
const connectionString = process.env.TEST_DATABASE_URL;
const loopback = "127.0.0.1";
const workspaces = "/api/v1/workspaces";
const apiEntry = fileURLToPath(
  new URL("../apps/server/src/index.ts", import.meta.url),
);

// Never include subprocess logs, session credentials or document text in CI.
function annotate(step) {
  if (process.env.GITHUB_ACTIONS === "true")
    console.error(
      "::error file=scripts/runtime-linux.test.mjs::Runtime integration failed at " +
        step,
    );
}

function decode(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Invalid JSON response");
  }
}

async function ports() {
  const probes = Array.from({ length: channel ? 4 : 3 }, () => createServer());
  try {
    return await Promise.all(
      probes.map(async (server) => {
        server.listen(0, loopback);
        await once(server, "listening");
        return String(server.address().port);
      }),
    );
  } finally {
    await Promise.all(
      probes.map((server) => new Promise((resolve) => server.close(resolve))),
    );
  }
}

// Require our own process to report its bind before ever sending requests
// to the selected port. Do not pass real GitHub or Runner settings through.
async function launch(binary, args, env, health, cleanup) {
  const child = spawn(binary, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let listening = false;
  const marker = "listening at " + new URL(health).origin;
  for (const stream of [child.stdout, child.stderr]) {
    let tail = "";
    stream.on("data", (chunk) => {
      if (listening) return;
      const received = tail + chunk.toString();
      listening = received.includes(marker);
      tail = received.slice(-marker.length);
    });
  }
  await once(child, "spawn");
  const exit = once(child, "exit");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await exit;
  };
  cleanup.defer(stop);
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    if (listening) {
      const response = await fetch(health, {
        signal: AbortSignal.timeout(2500),
      }).catch(() => null);
      if (response) {
        await response.body?.cancel();
        if (response.ok) return stop;
      }
    }
    await delay(100);
  }
  throw new Error("Local test process failed to become ready at " + health);
}

async function member(pool, cleanup) {
  const id = randomUUID();
  const login = "runner-" + randomInt(1, 2 ** 47);
  const token = randomBytes(32).toString("hex");
  await pool.query(
    "INSERT INTO weforge_collab.github_users(user_id,github_id,login) VALUES ($1,$2,$3)",
    [id, randomInt(1, 2 ** 47), login],
  );
  cleanup.defer(async () => {
    await pool.query("DELETE FROM weforge_collab.sessions WHERE user_id=$1", [
      id,
    ]);
    await pool.query(
      "DELETE FROM weforge_collab.github_users WHERE user_id=$1",
      [id],
    );
  });
  await pool.query(
    "INSERT INTO weforge_collab.sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '10 minutes')",
    [tokenHash(token), id],
  );
  return { login, cookie: "weforge_session=" + token };
}

function localHTTP(options, body) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: loopback,
        agent: false,
        signal: AbortSignal.timeout(5000),
        ...options,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, text }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

// The application intentionally retains volumes on stop. This one belongs
// to an isolated test Runner, so verify all labels before deleting it.
async function removeVolume(id, dir) {
  const name = "weforge-" + id;
  const options = {
    socketPath: "/var/run/docker.sock",
    path: "/v1.45/volumes/" + name,
  };
  const info = await localHTTP(options);
  if (info.status === 404) return;
  assert.equal(info.status, 200);
  const { Name, Labels } = decode(info.text);
  assert.equal(Name, name);
  assert.equal(Labels["dev.weforge.workspace"], id);
  assert.equal(Labels["dev.weforge.kind"], "volume");
  const owner = await readFile(join(dir, "owner"), "utf8");
  assert.ok(Labels["dev.weforge.runner"] === owner, "unexpected volume owner");
  assert.equal((await localHTTP({ ...options, method: "DELETE" })).status, 204);
}

async function preview({ ticket, url }, id, port, origin) {
  const host = `w-${id}.localhost:${port}`;
  assert.ok(
    url === `http://${host}/_weforge/preview`,
    "unexpected preview URL",
  );
  const page = (cookie) =>
    localHTTP({
      port,
      path: "/",
      headers: { Host: host, ...(cookie && { Cookie: cookie }) },
    });
  assert.equal((await page()).status, 403);
  const redeem = () =>
    localHTTP(
      {
        port,
        path: "/_weforge/preview",
        method: "POST",
        headers: {
          Host: host,
          Origin: origin,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      },
      new URLSearchParams({ ticket }).toString(),
    );
  const exchange = await redeem();
  assert.equal(exchange.status, 303);
  assert.equal((await redeem()).status, 403);
  const cookie = exchange.headers["set-cookie"][0].split(";")[0];
  const response = await page(cookie);
  assert.equal(response.status, 200);
  assert.ok(
    response.text.includes("你好，WeForge！"),
    "the Node template should serve the preview",
  );
  return () => page(cookie);
}

// Run against the production bundle with the same Host-preserving API and
// WebSocket proxy as local development. Never load a developer's .env file.
async function serveWeb(apiOrigin, port, cleanup) {
  const { preview } = await import("vite");
  const app = await preview({
    root: fileURLToPath(new URL("../apps/web", import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: "silent",
    preview: {
      host: loopback,
      port: Number(port),
      strictPort: true,
      proxy: { "/api": { target: apiOrigin, ws: true, changeOrigin: false } },
    },
  });
  cleanup.defer(() => app.close());
  return "http://" + loopback + ":" + port;
}

async function browserWorkspace({
  channel,
  origin,
  id,
  owner,
  editor,
  viewer,
  previewPort,
  cleanup,
  mark,
}) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ channel });
  cleanup.defer(() => browser.close());
  const button = (page, name) =>
    page.getByRole("button", { name, exact: true });
  const line = (page, hasText) =>
    page
      .locator(".workspace-editor:not([hidden]) .editor-host .view-line")
      .filter({ hasText });
  const saved = (page) =>
    page
      .locator(".workspace-editor:not([hidden]) .editor-statusbar")
      .getByText("已保存", { exact: true })
      .waitFor();
  const greeting = "wf-owner-editor";
  const previewUrl = "http://w-" + id + ".localhost:" + previewPort + "/";
  const workspaceUrl = origin + "/workspaces/" + id;
  let errors = 0;

  async function open(actor, url = workspaceUrl) {
    const context = await browser.newContext({ locale: "zh-CN" });
    context.setDefaultTimeout(25_000);
    const [name, value] = actor.cookie.split("=");
    await context.addCookies([
      { name, value, url: origin, httpOnly: true, sameSite: "Lax" },
    ]);
    const page = await context.newPage();
    page.on("pageerror", () => errors++);
    await page.goto(url);
    await page
      .locator(".account-login")
      .filter({ hasText: actor.login })
      .waitFor();
    await page
      .locator(
        '.workspace-editor:not([hidden]) .editor-connection[data-state="online"]',
      )
      .waitFor();
    return page;
  }

  async function openPreview(page) {
    const [tab] = await Promise.all([
      page.context().waitForEvent("page"),
      button(page, "打开预览").click(),
    ]);
    await tab.waitForURL(previewUrl);
    await tab.getByRole("heading", { name: greeting, exact: true }).waitFor();
    return tab;
  }

  mark("browser owner workspace and invitation");
  const primary = await open(owner);
  await button(primary, "分享工作区").click();
  await primary.getByLabel("GitHub 用户名").fill(editor.login);
  await button(primary, "保存成员权限").click();
  await primary.locator(".grant-form .success").waitFor();
  await button(primary, "关闭").click();

  mark("browser shared server document");
  await primary.getByRole("link", { name: "server.mjs", exact: true }).click();
  await primary
    .locator(
      '.workspace-editor:not([hidden]) .editor-filename [title="server.mjs"]',
    )
    .waitFor();
  await primary
    .locator(
      '.workspace-editor:not([hidden]) .editor-connection[data-state="online"]',
    )
    .waitFor();
  const peer = await open(editor, primary.url());
  const position = { x: 6, y: 8 };
  await line(primary, "你好，WeForge！").click({ position });
  await primary.keyboard.press("Home");
  await primary.keyboard.press("Shift+End");
  await primary.keyboard.insertText('const message = "wf-owner";');
  await saved(primary);

  mark("browser collaborative greeting");
  await line(peer, "wf-owner").click({ position });
  await peer.keyboard.press("End");
  // The owner's line ends in a quote and semicolon.
  await peer.keyboard.press("ArrowLeft");
  await peer.keyboard.press("ArrowLeft");
  await peer.keyboard.insertText("-editor");
  await saved(peer);
  await line(primary, greeting).waitFor();

  mark("browser Docker startup");
  await button(primary, "启动环境").click();
  await button(primary, "打开终端").click();
  mark("browser xterm input and Node startup");
  const shell = primary.getByRole("region", { name: "工作区终端" });
  await shell.getByText("终端 · /workspace", { exact: true }).waitFor();
  await shell.locator(".xterm-screen").click();
  await primary.keyboard.type("node server.mjs");
  await primary.keyboard.press("Enter");
  const output = shell.locator(".xterm-rows").filter({ hasText: "3000" });
  await output.waitFor();

  mark("browser file switch with live terminal");
  await primary.getByRole("link", { name: "README.md", exact: true }).click();
  await primary
    .locator(
      '.workspace-editor:not([hidden]) .editor-filename [title="README.md"]',
    )
    .waitFor();
  await output.waitFor();
  await button(primary, "收起终端").click();
  mark("browser owner preview");
  const project = await openPreview(primary);
  await button(primary, "展开终端").click();
  await output.waitFor();

  mark("browser read-only preview");
  const guest = await open(viewer);
  await guest
    .locator(".workspace-editor:not([hidden]) .editor-mode")
    .getByText("只读")
    .waitFor();
  await button(guest, "打开预览").waitFor();
  assert.equal(await button(guest, "打开终端").count(), 0);
  assert.equal(await button(guest, "停止环境").count(), 0);
  const shared = await openPreview(guest);

  mark("browser stop and preview revocation");
  primary.once("dialog", (dialog) => dialog.accept());
  await button(primary, "停止环境").click();
  await button(primary, "启动环境").waitFor();
  assert.equal(await shell.count(), 0);
  for (const tab of [project, shared])
    assert.equal((await tab.reload())?.status(), 403);
  assert.equal(errors, 0, "unexpected browser errors");
}

test(
  "Node workspace survives restart and preserves concurrent terminal and browser edits",
  {
    skip: !binary && "Set WE_FORGE_RUNNER_BIN for the Linux Docker test",
    timeout: channel ? 270_000 : 150_000,
  },
  async (t) => {
    let step = "Linux and database settings";
    const cleanup = new AsyncDisposableStack();
    t.after(async () => {
      if (step) annotate(step);
      try {
        await cleanup.disposeAsync();
      } catch (error) {
        annotate("cleanup");
        throw error;
      }
    });
    assert.equal(process.platform, "linux");
    assert.ok(
      connectionString,
      "Set TEST_DATABASE_URL to a disposable database",
    );
    const dir = await mkdtemp(join(tmpdir(), "weforge-linux-test-"));
    cleanup.defer(() => rm(dir, { recursive: true, force: true }));
    // Keep the latest Runner alive until Docker cleanup, even after a restart.
    const processes = new AsyncDisposableStack();
    cleanup.defer(() => processes.disposeAsync());
    const [runnerPort, apiPort, previewPort, webPort] = await ports();
    const origin = "http://" + loopback + ":" + apiPort;
    const runner = "http://" + loopback + ":" + runnerPort;
    const token = randomBytes(32).toString("hex");
    const startRunner = () =>
      launch(
        binary,
        [],
        {
          RUNNER_PORT: runnerPort,
          RUNNER_TOKEN: token,
          RUNNER_DATA_DIR: dir,
        },
        runner + "/readyz",
        processes,
      );
    const startApi = (appOrigin = origin) =>
      launch(
        process.execPath,
        [apiEntry],
        {
          API_PORT: apiPort,
          APP_ORIGIN: appOrigin,
          PREVIEW_PORT: previewPort,
          RUNNER_TOKEN: token,
          RUNNER_URL: runner,
          DATABASE_URL: connectionString,
          GITHUB_CLIENT_ID: "fixture",
          GITHUB_CLIENT_SECRET: "fixture",
          GITHUB_ORGANIZATION: "fixture",
        },
        origin + "/api/readyz",
        processes,
      );
    step = "Runner and Docker readiness";
    const stopRunner = await startRunner();
    step = "API and database readiness";
    const stopApi = await startApi();
    step = "test accounts";
    const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
    cleanup.defer(() => pool.end());
    const owner = await member(pool, cleanup);
    const viewer = await member(pool, cleanup);
    const editor = channel && (await member(pool, cleanup));

    async function api(actor, path, body, status = 200) {
      const res = await fetch(origin + path, {
        method: body ? "POST" : "GET",
        headers: {
          Cookie: actor.cookie,
          Origin: origin,
          "Content-Type": "application/json",
        },
        body: body && JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(40_000),
      });
      const data = decode(await res.text());
      assert.equal(
        res.status,
        status,
        `${body?.action ?? path} failed (${data.code ?? res.status})`,
      );
      assert.ok(
        !("previewPort" in data),
        "internal ports must not be sent to a browser",
      );
      return data;
    }

    step = "Node workspace creation";
    const {
      workspace: { id },
    } = await api(
      owner,
      workspaces,
      { name: "Linux integration", template: "node" },
      201,
    );
    const base = workspaces + "/" + id;
    const runtime = base + "/runtime";
    const run = (action, accept, actor = owner, status = 200) =>
      api(actor, runtime, { action, requestId: randomUUID(), accept }, status);
    cleanup.defer(async () => {
      // Only the generated workspace and users are removed. Runtime operation
      // records are deleted by the workspace foreign key.
      for (const table of [
        "updates",
        "receipts",
        "documents",
        "memberships",
        "workspaces",
      ]) {
        await pool.query(
          `DELETE FROM weforge_collab.${table} WHERE workspace_id=$1`,
          [id],
        );
      }
    });
    let running = false;
    cleanup.defer(async () => {
      if (running) {
        const res = await fetch(runner + "/v1/workspaces/" + id, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            action: "stop",
            generation: 1,
            operationSequence: Number.MAX_SAFE_INTEGER,
            requestId: randomUUID(),
            idempotencyKey: randomUUID(),
            files: [],
          }),
          signal: AbortSignal.timeout(20_000),
        });
        await res.body?.cancel();
        assert.equal(
          res.status,
          200,
          "could not stop isolated Docker workspace",
        );
      }
      await removeVolume(id, dir);
    });

    function socket(path, actor) {
      const ws = new WebSocket(origin.replace("http:", "ws:") + path, {
        origin,
        headers: { Cookie: actor.cookie },
        handshakeTimeout: 15_000,
      });
      ws.on("error", () => ws.terminate());
      cleanup.defer(() => ws.terminate());
      return ws;
    }
    function connect(path) {
      const ws = socket(path, owner);
      const events = on(ws, "message", {
        close: ["close"],
        signal: AbortSignal.timeout(30_000),
      });
      return {
        send: (message) => ws.send(JSON.stringify(message)),
        close: () => ws.close(),
        async next() {
          const { value, done } = await events.next();
          assert.ok(!done, "connection closed early on " + path);
          const message = decode(value[0]);
          assert.notEqual(message.type, "error", message.code);
          return message;
        },
      };
    }
    async function terminal(command, expected) {
      const ws = connect(runtime + "/terminal");
      assert.equal((await ws.next()).type, "output");
      ws.send({ type: "resize", cols: 100, rows: 30 });
      ws.send({ type: "input", data: command + "\r" });
      let seen = "";
      while (!seen.includes(expected)) {
        const message = await ws.next();
        assert.notEqual(
          message.type,
          "exit",
          "terminal exited before the expected output",
        );
        if (message.type === "output") seen += message.data;
      }
    }
    async function text(file, append) {
      const ws = connect(base + "/files/" + file.id + "/collab");
      const doc = new Y.Doc();
      try {
        const snapshot = await ws.next();
        assert.equal(snapshot.type, "snapshot");
        Y.applyUpdate(doc, Buffer.from(snapshot.update, "base64"));
        const content = doc.getText("content");
        if (append) {
          const vector = Y.encodeStateVector(doc);
          content.insert(content.length, append);
          const updateId = randomUUID();
          ws.send({
            type: "update",
            version: 1,
            updateId,
            update: Buffer.from(Y.encodeStateAsUpdate(doc, vector)).toString(
              "base64",
            ),
          });
          const ack = await ws.next();
          assert.equal(ack.type, "durabilityAck");
          assert.equal(ack.updateId, updateId);
        }
        return content.toString();
      } finally {
        ws.close();
        doc.destroy();
      }
    }

    const original = (await api(owner, base)).files;
    const readme = original.find((f) => f.name === "README.md");
    assert.ok(readme);
    step = "workspace access checks";
    await api(viewer, runtime, undefined, 403);
    await api(owner, base + "/members", {
      login: viewer.login,
      role: "viewer",
    });
    assert.equal((await api(owner, runtime)).state, "stopped");
    running = true;
    await run("start", undefined, viewer, 403);
    step = "Docker workspace startup";
    assert.equal((await run("start")).state, "running");
    step = "viewer terminal access check";
    await assert.rejects(
      once(socket(runtime + "/terminal", viewer), "open"),
      /Unexpected server response: 403/,
    );
    step = "terminal and Node template startup";
    await terminal(
      "printf '\\nwf-import\\n' >> README.md && node server.mjs",
      "3000",
    );
    step = "viewer preview and one-use ticket";
    const revisit = await preview(
      await run("preview", undefined, viewer),
      id,
      previewPort,
      origin,
    );
    step = "terminal import";
    const imported = await run("start");
    assert.equal(imported.state, "running");
    assert.ok(imported.imported?.includes(readme.name));
    step = "Yjs editor update";
    assert.ok(
      (await text(readme, "\nwf-editor\n")).includes("wf-import"),
      "external edit did not reach the editor",
    );

    step = "concurrent terminal update";
    // Wait for a marker generated by the shell, not its echo of the command.
    await terminal(
      "printf '\\nwf-terminal\\n' >> README.md && printf 'wf-ok%s\\n' done",
      "wf-okdone",
    );
    step = "conflict detection";
    const conflict = await run("start", undefined, owner, 409);
    assert.equal(conflict.code, "CONFLICT");
    assert.ok(
      conflict.digest && conflict.files.some((f) => f.name === readme.name),
    );
    assert.ok(conflict.files.every((f) => !("content" in f)));
    step = "confirmed conflict and external copy";
    const confirmed = await run("start", conflict.digest);
    assert.equal(confirmed.state, "running");
    const copy = (await api(owner, base)).files.find(
      (f) => !original.some((old) => old.id === f.id),
    );
    assert.ok(copy, "missing copy of the external edit");
    assert.ok(confirmed.copies?.includes(copy.name));
    assert.ok((await text(copy)).includes("wf-terminal"));
    step = "stop and preview revocation";
    assert.equal((await run("stop")).state, "stopped");
    running = false;
    assert.equal((await revisit()).status, 403);

    step = "API and Runner restart";
    await stopApi();
    await stopRunner();
    await startRunner();
    const stopRestoredApi = await startApi();
    step = "durable editor and terminal copies";
    assert.equal((await api(owner, runtime)).state, "stopped");
    assert.ok((await text(readme)).includes("wf-editor"));
    assert.ok((await text(copy)).includes("wf-terminal"));
    running = true;
    step = "workspace restart";
    assert.equal((await run("start")).state, "running");
    step = "restored Docker volume and preview";
    await terminal("grep -q wf-editor README.md && node server.mjs", "3000");
    await preview(await run("preview"), id, previewPort, origin);
    step = "final stop";
    assert.equal((await run("stop")).state, "stopped");
    running = false;
    if (channel) {
      step = "browser app and API proxy startup";
      await stopRestoredApi();
      const webOrigin = await serveWeb(origin, webPort, cleanup);
      await startApi(webOrigin);
      running = true;
      step = "isolated browser startup";
      await browserWorkspace({
        channel,
        origin: webOrigin,
        id,
        owner,
        editor,
        viewer,
        previewPort,
        cleanup,
        mark: (value) => {
          step = value;
        },
      });
      running = false;
    }
    step = "";
  },
);
