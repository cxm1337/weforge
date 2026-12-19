import assert from "node:assert/strict";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { before, after, test, type TestContext } from "node:test";
import { Pool } from "pg";
import * as Y from "yjs";
import { type ExternalChange } from "@weforge/protocol/runtime";
import { tokenHash } from "../src/auth/store.ts";
import {
  CollaborationJournal,
  migrateJournal,
  type DocumentKey,
} from "../src/collab/journal.ts";
import { initialText } from "../src/node-template.ts";
import { attachRuntime } from "../src/runtime/http.ts";
import { readRunnerConfig, type RunnerCommand } from "../src/runtime/runner.ts";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString)
  throw new Error("Set TEST_DATABASE_URL to a test database");
const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
const journal = new CollaborationJournal(pool);
before(() => migrateJournal(pool));
after(() => pool.end());

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return "http://127.0.0.1:" + address.port;
}
const command = (action = "start", accept?: string) => ({
  action,
  requestId: randomUUID(),
  accept,
});
const running = { state: "running", previewPort: 42000 };
type Reply = { status: number; body: object };
async function fixture(t: TestContext, enabled = true) {
  const workspaceId = randomUUID();
  const fileId = randomUUID();
  const key = { workspaceId, fileId };
  const user = randomUUID();
  const session = randomBytes(32).toString("hex");
  const credential = randomBytes(32).toString("hex");
  const requests: RunnerCommand[] = [];
  const refreshed: DocumentKey[] = [];
  const replies: Reply[] = [];
  let inspected = 0;
  let invalid = false;
  const runner = createServer(async (req, res) => {
    if (
      req.url !== "/v1/workspaces/" + workspaceId ||
      req.headers.authorization !== "Bearer " + credential ||
      req.headers.cookie ||
      req.headers.origin
    )
      invalid = true;
    if (req.method === "POST") {
      let text = "";
      for await (const chunk of req) text += chunk;
      requests.push(JSON.parse(text));
    } else inspected++;
    const reply = replies.shift() ?? { status: 200, body: running };
    res.writeHead(reply.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  const runnerUrl = await listen(runner);
  const api = createServer(async (req, res) => {
    if (!(await runtime.handle(req, res))) res.writeHead(404).end();
  });
  const origin = await listen(api);
  const runtime = attachRuntime(api, {
    pool,
    origin,
    ensureSchema: async () => {},
    refresh: (key) => refreshed.push(key),
    env: {
      RUNNER_URL: runnerUrl,
      RUNNER_TOKEN: enabled ? credential : undefined,
      PREVIEW_PORT: "0",
    },
  });
  t.after(async () => {
    runtime.close();
    runner.close();
    api.close();
    for (const table of [
      "updates",
      "receipts",
      "documents",
      "memberships",
      "workspaces",
    ]) {
      await pool.query(
        `DELETE FROM weforge_collab.${table} WHERE workspace_id=$1`,
        [workspaceId],
      );
    }
    await pool.query("DELETE FROM weforge_collab.sessions WHERE user_id=$1", [
      user,
    ]);
    await pool.query(
      "DELETE FROM weforge_collab.github_users WHERE user_id=$1",
      [user],
    );
    assert.equal(invalid, false);
  });
  await pool.query("INSERT INTO weforge_collab.workspaces VALUES ($1,'Demo')", [
    workspaceId,
  ]);
  await pool.query(
    "INSERT INTO weforge_collab.github_users VALUES ($1,$2,'test')",
    [user, randomInt(1, 2 ** 47)],
  );
  await pool.query(
    "INSERT INTO weforge_collab.sessions VALUES ($1,$2,now()+interval '1 hour')",
    [tokenHash(session), user],
  );
  await pool.query(
    "INSERT INTO weforge_collab.memberships VALUES ($1,$2,'editor')",
    [workspaceId, user],
  );
  const name = "src/message.ts";
  const content = "original";
  await pool.query(
    `INSERT INTO weforge_collab.documents
    (workspace_id,file_id,name,revision,checkpoint_revision,checkpoint)
    VALUES ($1,$2,$3,1,1,$4)`,
    [workspaceId, fileId, name, initialText(content)],
  );
  const endpoint = origin + "/api/v1/workspaces/" + workspaceId + "/runtime";
  async function send(body?: object, status = 200, from = origin) {
    const res = await fetch(endpoint, {
      method: body ? "POST" : "GET",
      headers: {
        cookie: "weforge_session=" + session,
        origin: from,
        "Content-Type": "application/json",
      },
      body: body && JSON.stringify(body),
    });
    const data = await res.json();
    assert.match(res.headers.get("x-request-id") ?? "", /^[a-f0-9-]{36}$/);
    if (status === 200 && body && "requestId" in body)
      assert.equal(res.headers.get("x-request-id"), body.requestId);
    assert.equal(res.status, status, JSON.stringify(data));
    assert.ok(!("previewPort" in data));
    return data;
  }
  async function read(id: string = fileId) {
    const state = await journal.recover({ workspaceId, fileId: id });
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, state.update);
      return doc.getText("content").toString();
    } finally {
      doc.destroy();
    }
  }
  async function edit() {
    const doc = new Y.Doc();
    const updateId = randomUUID();
    try {
      Y.applyUpdate(doc, (await journal.recover(key)).update);
      const before = Y.encodeStateVector(doc);
      doc.getText("content").insert(0, "web-");
      const bytes = Y.encodeStateAsUpdate(doc, before);
      await journal.append(key, updateId, bytes);
      return () => journal.append(key, updateId, bytes);
    } finally {
      doc.destroy();
    }
  }
  function changed(fields: Partial<ExternalChange> = {}) {
    const file = {
      id: fileId,
      name,
      revision: "1",
      content: "from terminal",
      ...fields,
    };
    replies.push({ status: 409, body: { code: "CONFLICT", files: [file] } });
    return file;
  }
  return {
    endpoint,
    origin,
    key,
    user,
    workspaceId,
    fileId,
    name,
    content,
    refreshed,
    requests,
    replies,
    send,
    read,
    edit,
    changed,
    inspections: () => inspected,
  };
}

test("execution is optional and its credentials are local to the configured Runner", async (t) => {
  assert.equal(readRunnerConfig({}), undefined);
  for (const url of [
    "https://example.com",
    "http://127.0.0.1:3002/path",
    "http://localhost:3002",
    "http://127.0.0.1:3002/?q",
  ])
    assert.throws(() =>
      readRunnerConfig({ RUNNER_TOKEN: "test", RUNNER_URL: url }),
    );
  const f = await fixture(t, false);
  assert.equal((await f.send()).state, "disabled");
  await f.send(command(), 503);
  assert.equal(f.requests.length + f.inspections(), 0);
});

test("viewers can preview but only current editors can start or stop", async (t) => {
  const f = await fixture(t);
  assert.equal((await fetch(f.endpoint)).status, 401);
  await f.send(command(), 403, "http://other.example");
  await f.send({ ...command(), files: [] }, 400);
  await f.send(command("stop", "0".repeat(64)), 400);
  await f.send(command("unknown"), 400);
  await pool.query(
    "UPDATE weforge_collab.memberships SET role='viewer' WHERE workspace_id=$1",
    [f.workspaceId],
  );
  await f.send(command(), 403);
  await f.send(command("stop"), 403);
  assert.deepEqual(await f.send(), { state: "running", preview: true });
  const grant = await f.send(command("preview"));
  assert.equal(
    new URL(grant.url).hostname,
    "w-" + f.workspaceId + ".localhost",
  );
  assert.ok(grant.ticket);
  await pool.query(
    "DELETE FROM weforge_collab.memberships WHERE workspace_id=$1",
    [f.workspaceId],
  );
  await f.send(undefined, 403);
  await f.send(command("preview"), 403);
  assert.equal(f.requests.length, 0);
  assert.equal(f.inspections(), 2);
});

test("network retries reuse a frozen snapshot and stale commands cannot revive a stopped workspace", async (t) => {
  const f = await fixture(t);
  const first = command();
  f.replies.push({ status: 503, body: { code: "UNAVAILABLE" } });
  await f.send(first, 503);
  await f.edit();
  const [a, b] = await Promise.all([f.send(first), f.send(first)]);
  assert.deepEqual(a, b);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.requests[0], f.requests[1]);
  assert.equal(f.requests[0].files?.[0].content, "original");
  assert.equal(f.requests[0].files?.[0].revision, "1");
  await f.send({ ...first, action: "stop" }, 409);
  f.replies.push({ status: 200, body: { state: "stopped" } });
  assert.equal((await f.send(command("stop"))).state, "stopped");
  await f.send(first, 409);
  assert.ok(f.requests[2].operationSequence > f.requests[1].operationSequence);
  assert.equal(f.requests.length, 3);
  const staged = await pool.query(
    "SELECT 1 FROM weforge_collab.runtime_operations WHERE workspace_id=$1 AND pending IS NOT NULL",
    [f.workspaceId],
  );
  assert.equal(staged.rowCount, 0);
});

test("an uncontested terminal edit advances the Yjs checkpoint without losing old receipts", async (t) => {
  const f = await fixture(t);
  const retry = await f.edit();
  const changed = f.changed({ revision: "2", content: "updated in terminal" });
  const result = await f.send(command());
  assert.deepEqual(result.imported, [f.name]);
  assert.deepEqual(f.refreshed, [f.key]);
  assert.equal(await f.read(), changed.content);
  assert.equal((await retry()).duplicate, true);
  const applied = f.requests[1].files![0];
  assert.equal(applied.content, changed.content);
  assert.equal(applied.revision, "3");
  assert.equal(
    applied.acceptDigest,
    createHash("sha256").update(changed.content).digest("hex"),
  );
  assert.ok(f.requests[1].operationSequence > f.requests[0].operationSequence);
  assert.notEqual(f.requests[0].idempotencyKey, f.requests[1].idempotencyKey);
});

test("concurrent changes require an exact confirmation and preserve both copies across retries", async (t) => {
  const f = await fixture(t);
  await f.edit();
  f.changed();
  const first = await f.send(command(), 409);
  assert.deepEqual(first.files, [{ name: f.name }]);
  assert.equal(await f.read(), "web-original");
  const update = f.changed({ content: "terminal changed again" });
  const second = await f.send(command("start", first.digest), 409);
  assert.notEqual(second.digest, first.digest);
  assert.equal(f.requests.length, 2);
  f.changed(update);
  const confirm = command("start", second.digest);
  const done = await f.send(confirm);
  assert.deepEqual(await f.send(confirm), done);
  assert.equal(f.requests.length, 4);
  const files = f.requests.at(-1)!.files!;
  assert.equal(files.length, 2);
  assert.equal(files[0].content, "web-original");
  assert.equal(await f.read(files[1].id), update.content);
  assert.deepEqual(done.copies, [files[1].name]);
  assert.deepEqual(f.refreshed, []);
});

test("a terminal deletion cannot erase editor data; an editor deletion is not resurrected", async (t) => {
  const f = await fixture(t);
  const removed = f.changed({ deleted: true, content: "" });
  const confirmation = await f.send(command(), 409);
  f.changed(removed);
  const done = await f.send(command("start", confirmation.digest));
  assert.deepEqual(done.restored, [f.name]);
  assert.equal(f.requests.at(-1)!.files![0].acceptDigest, "deleted");
  assert.equal(await f.read(), "original");
  await journal.tombstone(f.key);
  f.changed();
  const deleted = await f.send(command(), 409);
  f.changed();
  await f.send(command("start", deleted.digest));
  const applied = f.requests.at(-1)!;
  assert.equal(applied.accepted![0].id, f.fileId);
  assert.equal(applied.files!.length, 1);
  assert.notEqual(applied.files![0].id, f.fileId);
  assert.equal(applied.files![0].content, "from terminal");
  await assert.rejects(journal.recover(f.key), /document_deleted/);
});

test("a move and an untracked target never replace an editor's file without review", async (t) => {
  const f = await fixture(t);
  await pool.query(
    "UPDATE weforge_collab.documents SET name='moved.ts' WHERE workspace_id=$1",
    [f.workspaceId],
  );
  f.changed();
  await f.send(command(), 409);
  const incoming = f.changed({
    name: "moved.ts",
    untracked: true,
    revision: "0",
  });
  const review = await f.send(command(), 409);
  assert.ok(review.files[0].untracked);
  f.changed(incoming);
  const done = await f.send(command("start", review.digest));
  assert.equal(done.copies.length, 1);
  assert.equal(await f.read(), f.content);
  assert.equal(f.requests.at(-1)!.files![0].name, "moved.ts");
});

test("Runner outages and capacity limits give a controlled response", async (t) => {
  const f = await fixture(t);
  f.replies.push(
    { status: 200, body: { state: "failed", reason: "OOM_KILLED" } },
    { status: 200, body: { state: "stopped" } },
    { status: 507, body: { code: "RESOURCE_EXHAUSTED" } },
    { status: 500, body: { details: "internal details" } },
  );
  assert.match((await f.send()).reason, /内存/);
  await f.send(command("preview"), 409);
  assert.equal((await f.send(command(), 413)).code, "RESOURCE_EXHAUSTED");
  const failed = await f.send(undefined, 503);
  assert.equal(failed.code, "UNAVAILABLE");
  assert.ok(!JSON.stringify(failed).includes("internal"));
});
