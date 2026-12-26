import { unzipSync } from "fflate";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, test, type TestContext } from "node:test";
import { Pool } from "pg";
import * as Y from "yjs";
import {
  filePathSchema,
  workspacesPath,
  type Workspace,
  type WorkspaceDetail,
  type WorkspaceFile,
} from "@weforge/protocol/workspaces";
import {
  createSession,
  revokeSession,
  sessionIdentity,
} from "../src/auth/store.ts";
import { CollaborationJournal, migrateJournal } from "../src/collab/journal.ts";
import { fileHistory } from "../src/collab/versions.ts";
import { transaction } from "../src/database.ts";
import { createWorkspaceHandler } from "../src/workspaces.ts";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString)
  throw new Error("Set TEST_DATABASE_URL to a test database");
const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000 });
const origin = "https://weforge.example";
const journal = new CollaborationJournal(pool);
before(() => migrateJournal(pool));
after(() => pool.end());

async function fixture(t: TestContext) {
  const users: number[] = [];
  const workspaceIds: string[] = [];
  const server = createServer(createWorkspaceHandler(pool, origin));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}${workspacesPath}`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const table of [
      "updates",
      "receipts",
      "documents",
      "memberships",
      "workspaces",
    ]) {
      await pool.query(
        `DELETE FROM weforge_collab.${table} WHERE workspace_id = ANY($1::uuid[])`,
        [workspaceIds],
      );
    }
    await pool.query(
      "DELETE FROM weforge_collab.sessions WHERE user_id IN (SELECT user_id FROM weforge_collab.github_users WHERE github_id = ANY($1::bigint[]))",
      [users],
    );
    await pool.query(
      "DELETE FROM weforge_collab.github_users WHERE github_id = ANY($1::bigint[])",
      [users],
    );
  });
  async function user() {
    const id = randomInt(1, 2 ** 47);
    const login = "member-" + id;
    users.push(id);
    const token = await createSession(pool, { id, login });
    const identity = await sessionIdentity(pool, token);
    assert.ok(identity);
    const cookie = "weforge_session=" + token;
    const get = (path = "") => fetch(base + path, { headers: { cookie } });
    function post(path: string, body: object, source = origin) {
      return fetch(base + path, {
        method: "POST",
        headers: { cookie, origin: source, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    }
    return { id, userId: identity.id, login, token, get, post };
  }
  async function project(template?: "node") {
    const owner = await user();
    const created = await owner.post("", { name: "Files", template });
    assert.equal(created.status, 201);
    const { workspace } = (await created.json()) as { workspace: Workspace };
    workspaceIds.push(workspace.id);
    const path = "/" + workspace.id;
    const detail = async () =>
      (await (await owner.get(path)).json()) as WorkspaceDetail;
    return { owner, workspace, path, detail };
  }
  return { base, user, workspaceIds, project };
}

test("members can create and open root files according to their current role", async (t) => {
  const f = await fixture(t);
  const owner = await f.user();
  const collaborator = await f.user();
  assert.equal((await fetch(f.base)).status, 401);
  assert.deepEqual(await (await owner.get()).json(), { workspaces: [] });
  assert.equal(
    (await owner.post("", { name: "Other" }, "https://other.example")).status,
    403,
  );
  const created = await owner.post("", { name: "Shared project" });
  assert.equal(created.status, 201);
  const { workspace } = (await created.json()) as { workspace: Workspace };
  f.workspaceIds.push(workspace.id);
  assert.equal(workspace.role, "owner");
  assert.equal(workspace.name, "Shared project");
  const path = "/" + workspace.id;
  const overview = (await (await owner.get(path)).json()) as WorkspaceDetail;
  assert.equal(overview.userId, owner.userId);
  assert.deepEqual(overview.workspace, workspace);
  assert.deepEqual(overview.members, [
    { id: owner.userId, login: owner.login, role: "owner" },
  ]);
  assert.equal(overview.files.length, 1);
  assert.equal(overview.files[0].name, "README.md");
  assert.equal(
    (
      await journal.recover({
        workspaceId: workspace.id,
        fileId: overview.files[0].id,
      })
    ).revision,
    0n,
  );
  assert.deepEqual(await (await collaborator.get()).json(), { workspaces: [] });
  assert.equal((await collaborator.get(path)).status, 404);
  assert.equal(
    (await collaborator.post(path + "/files", { name: "invisible" })).status,
    404,
  );
  const grant = (login: string, role: string) =>
    owner.post(path + "/members", { login, role });
  assert.equal((await grant("nobody-" + randomUUID(), "editor")).status, 404);
  assert.equal((await grant(collaborator.login, "owner")).status, 400);
  assert.equal((await grant(owner.login, "viewer")).status, 409);
  const member = await grant(collaborator.login.toUpperCase(), "editor");
  assert.equal(member.status, 200);
  const memberResponse = await member.json();
  assert.deepEqual(memberResponse.member, {
    id: collaborator.userId,
    login: collaborator.login,
    role: "editor",
  });
  assert.notEqual(memberResponse.member.id, overview.members[0].id);
  assert.deepEqual(await (await collaborator.get()).json(), {
    workspaces: [{ ...workspace, role: "editor" }],
  });
  assert.equal(
    (
      await collaborator.post(path + "/members", {
        login: owner.login,
        role: "viewer",
      })
    ).status,
    403,
  );
  for (const name of [
    "../file",
    "src\\file",
    ".",
    "..",
    "  ",
    "a\u0000b",
    "x".repeat(256),
  ]) {
    assert.equal(
      (await collaborator.post(path + "/files", { name })).status,
      400,
    );
  }
  const create = () =>
    collaborator.post(path + "/files", { name: "notes.txt" });
  const responses = await Promise.all([create(), create()]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
  const { file } = await responses.find((r) => r.status === 201)!.json();
  assert.equal(
    (await journal.recover({ workspaceId: workspace.id, fileId: file.id }))
      .revision,
    0n,
  );
  assert.equal((await grant(collaborator.login, "viewer")).status, 200);
  assert.equal(
    (await collaborator.post(path + "/files", { name: "blocked.txt" })).status,
    403,
  );
  const readOnly = (await (
    await collaborator.get(path)
  ).json()) as WorkspaceDetail;
  assert.equal(readOnly.workspace.role, "viewer");
  assert.deepEqual(
    readOnly.files.map((f) => f.id).sort(),
    [file.id, overview.files[0].id].sort(),
  );
  assert.ok(
    readOnly.members.some(
      (m) => m.login === collaborator.login && m.role === "viewer",
    ),
  );
  await revokeSession(pool, owner.token);
  assert.equal((await owner.get(path)).status, 401);
  assert.equal(
    (await owner.post(path + "/files", { name: "after-logout" })).status,
    401,
  );
});

test("existing memberships and journal documents keep their IDs and tombstones", async (t) => {
  const f = await fixture(t);
  const owner = await f.user();
  const workspaceId = randomUUID();
  const first = { workspaceId, fileId: randomUUID() };
  const deleted = { workspaceId, fileId: randomUUID() };
  f.workspaceIds.push(workspaceId);
  await pool.query(
    "INSERT INTO weforge_collab.memberships (workspace_id, user_id, role) SELECT $1, user_id, 'owner' FROM weforge_collab.github_users WHERE github_id = $2",
    [workspaceId, owner.id],
  );
  await journal.create(first);
  await journal.create(deleted);
  await journal.tombstone(deleted);
  const path = "/" + workspaceId;
  const detail = await (await owner.get(path)).json();
  assert.deepEqual(detail.workspace, {
    id: workspaceId,
    name: workspaceId,
    role: "owner",
  });
  assert.deepEqual(detail.files, [
    { id: first.fileId, name: first.fileId, pathVersion: "0", revision: "0" },
  ]);
  assert.equal(
    (await owner.post(path + "/files", { name: first.fileId })).status,
    409,
  );
  assert.equal(
    (await owner.post(path + "/files", { name: deleted.fileId })).status,
    201,
  );
});

test("relative paths reject ambiguous segments and enforce UTF-8 byte limits", () => {
  const maxPart = "文".repeat(85);
  for (const path of [
    "README.md",
    ".github/actions/ci.yml",
    "src/文件 名.ts",
    maxPart + "/" + maxPart.slice(1) + "/abc",
  ])
    assert.ok(filePathSchema.safeParse(path).success, path);
  for (const path of [
    "src/../file",
    "src/./file",
    "/root",
    "dir/",
    "src//file",
    "a\\b",
    "C:/file",
    "src/ file",
    "src /file",
    "\nfile",
    "f\u007file",
    "src/\ud800",
    maxPart + "a",
    maxPart + "/" + maxPart.slice(1) + "/abcd",
  ])
    assert.equal(filePathSchema.safeParse(path).success, false, path);
});

test("file and directory conflicts are serialized across create and move", async (t) => {
  const { owner, path, detail } = await (await fixture(t)).project();
  const create = (name: string, resource = path) =>
    owner.post(resource + "/files", { name });
  const responses = await Promise.all([
    create("lib"),
    create("lib/index.js", path.toUpperCase()),
  ]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
  assert.equal((await create("src/ui/a.ts")).status, 201);
  for (const name of ["src", "src/ui", "src/ui/a.ts", "src/ui/a.ts/index"]) {
    assert.equal((await create(name)).status, 409);
  }
  assert.equal((await create("src/ui/a.tsx")).status, 201);
  const readme = (await detail()).files.find(
    (file) => file.name === "README.md",
  )!;
  const move = (name: string) =>
    owner.post(path + "/files/" + readme.id + "/move", {
      name,
      pathVersion: readme.pathVersion,
    });
  assert.equal((await move("src/ui")).status, 409);
  assert.equal((await move("src/ui/a.ts")).status, 409);
  assert.equal((await move("src/./b.ts")).status, 400);
  const competing = await Promise.all([move("app"), create("app/main.ts")]);
  assert.deepEqual(
    competing.map((r) => r.status),
    competing[0].status === 200 ? [200, 409] : [409, 201],
  );
});

test("moves keep the document, reject stale paths and never resurrect a tombstone", async (t) => {
  const { owner, workspace, path, detail } = await (await fixture(t)).project();
  const original = (await detail()).files[0];
  const route = path + "/files/" + original.id;
  const key = { workspaceId: workspace.id, fileId: original.id };
  const doc = new Y.Doc();
  t.after(() => doc.destroy());
  doc.getText("content").insert(0, "keep");
  const bytes = Y.encodeStateAsUpdate(doc);
  const updateId = randomUUID();
  const move = (name: string, pathVersion: string) =>
    owner.post(route + "/move", { name, pathVersion });
  const remove = (file: WorkspaceFile) =>
    owner.post(route + "/delete", {
      revision: file.revision,
      pathVersion: file.pathVersion,
    });
  const [moved] = await Promise.all([
    move("src/docs/guide.md", "0"),
    journal.append(key, updateId, bytes),
  ]);
  assert.equal(moved.status, 200);
  const first = (await detail()).files[0];
  assert.deepEqual(first, {
    ...original,
    name: "src/docs/guide.md",
    pathVersion: "1",
    revision: "1",
  });
  const recovered = await journal.recover(key);
  const copy = new Y.Doc();
  Y.applyUpdate(copy, recovered.update);
  assert.equal(copy.getText("content").toString(), "keep");
  copy.destroy();
  assert.equal((await journal.append(key, updateId, bytes)).duplicate, true);
  assert.equal((await move(original.name, "1")).status, 200);
  assert.equal((await move("late.md", "0")).status, 409);
  assert.equal((await remove({ ...original, revision: "1" })).status, 409);
  assert.equal((await remove({ ...original, pathVersion: "2" })).status, 409);
  assert.equal((await owner.post(route + "/delete", {})).status, 400);
  assert.equal((await remove((await detail()).files[0])).status, 200);
  assert.deepEqual((await detail()).files, []);
  assert.equal((await move("late.md", "2")).status, 404);
  await assert.rejects(journal.append(key, randomUUID(), bytes), {
    code: "document_deleted",
  });
  await assert.rejects(journal.recover(key), { code: "document_deleted" });
  const replacement = await owner.post(path + "/files", {
    name: original.name,
  });
  assert.equal(replacement.status, 201);
  const next = (await detail()).files[0];
  assert.notEqual(next.id, original.id);
  assert.equal(next.revision, "0");
});

test("only owners remove other members, and revoked members lose all file actions", async (t) => {
  const f = await fixture(t);
  const { owner, path, detail } = await f.project();
  const collaborator = await f.user();
  const grant = (role: string) =>
    owner.post(path + "/members", { login: collaborator.login, role });
  assert.equal((await grant("viewer")).status, 200);
  const {
    members,
    files: [file],
  } = await detail();
  const route = path + "/files/" + file.id;
  const ownerId = members.find((m) => m.role === "owner")!.id;
  const userId = members.find((m) => m.role === "viewer")!.id;
  const remove = path + "/members/" + userId + "/remove";
  assert.equal(
    (await owner.post(path + "/members/" + ownerId + "/remove", {})).status,
    404,
  );
  assert.equal((await collaborator.post(remove, {})).status, 403);
  const move = () =>
    collaborator.post(route + "/move", {
      name: "src/renamed.md",
      pathVersion: file.pathVersion,
    });
  assert.equal((await move()).status, 403);
  assert.equal((await collaborator.post(route + "/delete", file)).status, 403);
  assert.equal((await grant("editor")).status, 200);
  assert.equal((await collaborator.post(remove, {})).status, 403);
  assert.equal((await move()).status, 200);
  assert.equal(
    (await owner.post(remove, {}, "https://other.example")).status,
    403,
  );
  assert.equal((await owner.post(remove, {})).status, 200);
  assert.equal((await collaborator.get(path)).status, 404);
  assert.equal((await move()).status, 404);
  assert.equal((await owner.post(remove, {})).status, 404);
  assert.equal((await detail()).members.length, 1);
});

test("the optional Node template seeds editable Yjs documents once", async (t) => {
  const { workspace, detail } = await (await fixture(t)).project("node");
  const { files } = await detail();
  assert.deepEqual(files.map((f) => f.name).sort(), [
    "README.md",
    "server.mjs",
  ]);
  for (const file of files) {
    const snapshot = await journal.recover({
      workspaceId: workspace.id,
      fileId: file.id,
    });
    const doc = new Y.Doc();
    Y.applyUpdate(doc, snapshot.update);
    assert.match(
      doc.getText("content").toString(),
      file.name === "README.md" ? /server\.mjs/ : /createServer/,
    );
    doc.destroy();
  }
});

test("project ZIP contains only the latest saved text and follows workspace read access", async (t) => {
  const f = await fixture(t);
  const { owner, workspace, path, detail } = await f.project("node");
  const guest = await f.user();
  const zipPath = path + "/archive";
  assert.equal((await fetch(f.base + zipPath)).status, 401);
  assert.equal((await guest.get(zipPath)).status, 404);
  assert.equal((await owner.post(zipPath, {})).status, 405);
  assert.equal(
    (
      await owner.post(path + "/members", {
        login: guest.login,
        role: "viewer",
      })
    ).status,
    200,
  );
  const data = await detail();
  const readme = data.files.find((file) => file.name === "README.md")!;
  const key = { workspaceId: workspace.id, fileId: readme.id };
  const doc = new Y.Doc();
  Y.applyUpdate(doc, (await journal.recover(key)).update);
  const vector = Y.encodeStateVector(doc);
  doc.getText("content").insert(0, "已保存的协作内容\n");
  await journal.append(key, randomUUID(), Y.encodeStateAsUpdate(doc, vector));
  assert.equal(
    (
      await owner.post(path + "/files/" + readme.id + "/move", {
        name: "docs/说明.md",
        pathVersion: "0",
      })
    ).status,
    200,
  );
  const other = data.files.find((file) => file.name === "server.mjs")!;
  await journal.tombstone({ workspaceId: workspace.id, fileId: other.id });
  assert.equal(
    (await owner.post(path + "/files", { name: "empty.txt" })).status,
    201,
  );
  const res = await guest.get(zipPath);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/zip");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.match(res.headers.get("content-disposition") ?? "", /^attachment/);
  const entries = unzipSync(new Uint8Array(await res.arrayBuffer()));
  assert.deepEqual(Object.keys(entries).sort(), ["docs/说明.md", "empty.txt"]);
  assert.equal(entries["empty.txt"].byteLength, 0);
  assert.equal(
    Buffer.from(entries["docs/说明.md"]).toString(),
    doc.getText("content").toString(),
  );
  doc.destroy();
  await owner.post(path + "/members/" + guest.userId + "/remove", {});
  assert.equal((await guest.get(zipPath)).status, 404);
});

test("file history follows moves, rejects stale restores and protects read-only members", async (t) => {
  const f = await fixture(t);
  const { owner, workspace, path, detail } = await f.project();
  const viewer = await f.user();
  const file = (await detail()).files[0];
  const key = { workspaceId: workspace.id, fileId: file.id };
  const url = path + "/files/" + file.id;
  const endpoint = url + "/history";
  const userId = owner.userId;
  const save = {
    action: "save",
    userId,
    expectedRevision: "0",
    label: "初始版本",
  };
  assert.equal((await viewer.get(endpoint)).status, 404);
  assert.equal(
    (
      await owner.post(path + "/members", {
        login: viewer.login,
        role: "viewer",
      })
    ).status,
    200,
  );
  assert.equal(
    (await viewer.post(endpoint, { ...save, userId: viewer.userId })).status,
    403,
  );
  assert.equal(
    (await owner.post(endpoint, { ...save, userId: viewer.userId })).status,
    403,
  );
  assert.equal(
    (await owner.post(endpoint, save, "https://other.example")).status,
    403,
  );
  assert.equal(
    (await owner.post(endpoint, { ...save, label: " " })).status,
    400,
  );
  assert.equal((await owner.post(endpoint, save)).status, 200);
  assert.equal((await owner.post(endpoint, save)).status, 409);
  assert.equal(
    (
      await owner.post(url + "/move", {
        name: "src/guide.md",
        pathVersion: "0",
      })
    ).status,
    200,
  );
  const doc = new Y.Doc();
  doc.getText("content").insert(0, "第二版 🚀");
  const update = Y.encodeStateAsUpdate(doc);
  const id = randomUUID();
  await journal.append(key, id, update);
  await journal.compact(key);
  const comparison = await (await viewer.get(endpoint + "?revision=0")).json();
  assert.deepEqual(comparison, {
    currentRevision: "1",
    original: "",
    modified: "第二版 🚀",
  });
  const restore = {
    action: "restore",
    userId,
    expectedRevision: "1",
    revision: "0",
  };
  assert.equal(
    (await viewer.post(endpoint, { ...restore, userId: viewer.userId })).status,
    403,
  );
  assert.equal(
    (await owner.post(endpoint, { ...restore, expectedRevision: "0" })).status,
    409,
  );
  assert.equal(
    (await owner.post(endpoint, { ...restore, revision: "10" })).status,
    404,
  );
  assert.equal(
    (await owner.get(endpoint + "?revision=not-a-number")).status,
    400,
  );
  await assert.rejects(
    transaction(pool, "write", async (client) => {
      await fileHistory(
        client,
        journal,
        workspace,
        file.id,
        { id: userId, login: owner.login },
        new URLSearchParams(),
        restore,
      );
      throw new Error("rollback restore");
    }),
    /rollback restore/,
  );
  assert.deepEqual(
    await (await owner.get(endpoint + "?revision=0")).json(),
    comparison,
  );
  const results = await Promise.all([
    owner.post(endpoint, restore),
    owner.post(endpoint, restore),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await journal.append(key, id, update)).duplicate, true);
  const versions = await (await viewer.get(endpoint)).json();
  assert.equal(versions.currentRevision, "2");
  assert.deepEqual(
    versions.versions.map((v: { kind: string }) => v.kind),
    ["restore", "backup", "manual"],
  );
  assert.equal(versions.versions[2].creator, owner.login);
  assert.equal(versions.versions[2].label, "初始版本");
  assert.deepEqual(
    await (await owner.get(endpoint + "?revision=1&against=0")).json(),
    { currentRevision: "2", original: "第二版 🚀", modified: "" },
  );
  assert.equal(
    (
      await owner.post(endpoint, {
        ...restore,
        revision: "1",
        expectedRevision: "2",
      })
    ).status,
    200,
  );
  assert.equal(
    (await (await owner.get(endpoint + "?revision=0")).json()).modified,
    "第二版 🚀",
  );
  assert.equal(
    (await owner.post(url + "/delete", { revision: "3", pathVersion: "1" }))
      .status,
    200,
  );
  assert.equal((await owner.get(endpoint)).status, 404);
  doc.destroy();
});

test("history measures UTF-8 bytes and never restores without a backup", async (t) => {
  const f = await fixture(t);
  const { owner, workspace, path, detail } = await f.project();
  const file = (await detail()).files[0];
  const key = { workspaceId: workspace.id, fileId: file.id };
  const endpoint = path + "/files/" + file.id + "/history";
  const doc = new Y.Doc();
  const append = async (value: string) => {
    const vector = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, value);
    await journal.append(key, randomUUID(), Y.encodeStateAsUpdate(doc, vector));
  };
  const save = {
    action: "save",
    userId: owner.userId,
    label: "limit",
    expectedRevision: "2",
  };
  await append("🚀".repeat(131072));
  await append("🚀".repeat(131072));
  assert.equal((await owner.post(endpoint, save)).status, 200);
  await append("x");
  assert.equal(
    (await owner.post(endpoint, { ...save, expectedRevision: "3" })).status,
    413,
  );
  assert.equal((await owner.get(endpoint + "?revision=2")).status, 413);
  assert.equal(
    (
      await owner.post(endpoint, {
        action: "restore",
        userId: owner.userId,
        expectedRevision: "3",
        revision: "2",
      })
    ).status,
    413,
  );
  const list = await (await owner.get(endpoint)).json();
  assert.equal(list.currentRevision, "3");
  assert.equal(list.versions.length, 1);
  const restored = new Y.Doc();
  Y.applyUpdate(restored, (await journal.recover(key)).update);
  assert.ok(
    restored.getText("content").toString() ===
      doc.getText("content").toString(),
  );
  restored.destroy();
  doc.destroy();
});

test("history retains only the newest 50 revisions in numeric order", async (t) => {
  const f = await fixture(t);
  const { owner, workspace, path, detail } = await f.project();
  const file = (await detail()).files[0];
  const key = { workspaceId: workspace.id, fileId: file.id };
  const endpoint = path + "/files/" + file.id + "/history";
  const doc = new Y.Doc();
  for (let i = 1; i <= 51; i++) {
    const vector = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "x");
    await journal.append(key, randomUUID(), Y.encodeStateAsUpdate(doc, vector));
    const result = await owner.post(endpoint, {
      action: "save",
      userId: owner.userId,
      expectedRevision: String(i),
      label: "version " + i,
    });
    assert.equal(result.status, 200);
  }
  const list = await (await owner.get(endpoint)).json();
  assert.equal(list.versions.length, 50);
  assert.equal(list.versions[0].revision, "51");
  assert.equal(list.versions[49].revision, "2");
  assert.equal((await owner.get(endpoint + "?revision=1")).status, 404);
  doc.destroy();
});
