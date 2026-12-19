const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const sync = require("./workspace.cjs");

const hash = (content) => createHash("sha256").update(content).digest("hex");
const file = (id, name, content, revision = "1") => ({
  id,
  name,
  content,
  revision,
});
const manifest = (files) =>
  files.map(({ content, ...rest }) => ({ ...rest, digest: hash(content) }));
const read = (name) => fs.readFileSync(name, "utf8");

function workspace(t, files) {
  const parent = process.cwd();
  const temp = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(temp, "weforge-fs-"));
  t.after(() => {
    process.chdir(parent);
    assert.equal(path.dirname(fs.realpathSync(dir)), temp);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  assert.deepEqual(sync({ manifest: [], files }), { files: [] });
  return manifest(files);
}

test("materialize, rename and swap paths, retain untracked neighbors", (t) => {
  const left = file("a", "src/app.mjs", "前端\n"),
    right = file("b", "entry", "b");
  const baseline = workspace(t, [left, right]);
  fs.writeFileSync("src/local", "keep");
  const files = [
    { ...left, name: "entry" },
    { ...right, name: "src/app.mjs" },
  ];
  assert.deepEqual(sync({ manifest: baseline, files }), { files: [] });
  assert.equal(read("entry"), left.content);
  assert.equal(read("src/app.mjs"), right.content);
  assert.deepEqual(sync({ manifest: baseline, files }), { files: [] }); // interrupted host commit
  assert.deepEqual(sync({ manifest: manifest(files), files: [] }), {
    files: [],
  });
  assert.equal(fs.existsSync("entry"), false);
  assert.equal(fs.existsSync("src/app.mjs"), false);
  assert.equal(read("src/local"), "keep");
});

test("do not rewrite identical files or reset executable bits", (t) => {
  const same = file("a", "hello", "hello");
  const baseline = workspace(t, [same]);
  fs.utimesSync("hello", 123, 123);
  const old = fs.statSync("hello");
  const files = [{ ...same, revision: "2" }];
  assert.deepEqual(sync({ manifest: baseline, files }), { files: [] });
  assert.equal(fs.statSync("hello").mtimeMs, old.mtimeMs);
  assert.equal(fs.statSync("hello").ino, old.ino);
});

test("detect every change before updating any file, compare accepted bytes again", (t) => {
  const a = file("a", "first", "original"),
    b = file("b", "second", "old"),
    c = file("c", "last", "old");
  const baseline = workspace(t, [a, b, c]);
  const files = [
    { ...a, content: "editor" },
    { ...b, content: "editor" },
    { ...c, content: "editor" },
  ];
  fs.writeFileSync(b.name, "外部修改");
  fs.unlinkSync(c.name);
  const changes = [
    { ...b, content: "外部修改" },
    { ...c, content: "", deleted: true },
  ];
  assert.deepEqual(sync({ manifest: baseline }), { files: changes });
  assert.deepEqual(sync({ manifest: baseline, files }), { files: changes });
  assert.equal(read(a.name), "original");
  files[1].acceptDigest = hash("外部修改");
  files[2].acceptDigest = "deleted";
  fs.writeFileSync(b.name, "newer");
  assert.deepEqual(sync({ manifest: baseline, files }), {
    files: [{ ...b, content: "newer" }],
  });
  assert.equal(read(a.name), "original");
  files[1].acceptDigest = hash("newer");
  assert.deepEqual(sync({ manifest: baseline, files }), { files: [] });
  for (const f of files) assert.equal(read(f.name), f.content);
});

test("accept a deletion of a modified document only with the observed digest", (t) => {
  const a = file("x", "gone", "original", "17");
  const baseline = workspace(t, [a]);
  fs.writeFileSync("gone", "changed");
  assert.deepEqual(sync({ manifest: baseline, files: [] }), {
    files: [{ ...a, content: "changed" }],
  });
  assert.equal(read("gone"), "changed");
  const accepted = [{ id: a.id, acceptDigest: hash("changed") }];
  assert.deepEqual(sync({ manifest: baseline, files: [], accepted }), {
    files: [],
  });
  assert.equal(fs.existsSync("gone"), false);
});

test("preserve untracked files unless content matches or explicitly accepted", (t) => {
  const baseline = workspace(t, []);
  fs.writeFileSync("new", "terminal");
  const f = file("id", "new", "editor");
  assert.deepEqual(sync({ manifest: baseline, files: [f] }), {
    files: [{ ...f, revision: "0", content: "terminal", untracked: true }],
  });
  assert.equal(read("new"), "terminal");
  assert.deepEqual(
    sync({ manifest: baseline, files: [{ ...f, content: "terminal" }] }),
    { files: [] },
  );
  assert.deepEqual(
    sync({
      manifest: baseline,
      files: [{ ...f, acceptDigest: hash("terminal") }],
    }),
    { files: [] },
  );
  assert.equal(read("new"), "editor");
});

test("file-directory transitions never discard untracked siblings", (t) => {
  const f = file("a", "a", "A");
  const g = { ...f, name: "a/sub/index.js" };
  const baseline = workspace(t, [f]);
  assert.deepEqual(sync({ manifest: baseline, files: [g] }), { files: [] });
  assert.deepEqual(sync({ manifest: baseline, files: [g] }), { files: [] });
  fs.writeFileSync("a/local", "keep");
  assert.throws(() => sync({ manifest: manifest([g]), files: [f] }));
  assert.equal(read("a/local"), "keep");
  assert.equal(read(g.name), "A");
  fs.unlinkSync("a/local");
  assert.deepEqual(sync({ manifest: manifest([g]), files: [f] }), {
    files: [],
  });
  assert.equal(read(f.name), "A");
  assert.deepEqual(sync({ manifest: manifest([g]), files: [f] }), {
    files: [],
  });
});

test("recover a completed move without hiding later external edits", (t) => {
  const f = file("x", "before", "original");
  const baseline = workspace(t, [f]);
  const files = [{ ...f, name: "after" }];
  assert.deepEqual(sync({ manifest: baseline, files }), { files: [] });
  assert.deepEqual(sync({ manifest: baseline, files }), { files: [] });
  fs.writeFileSync("after", "outside");
  const conflicts = sync({ manifest: baseline, files }).files;
  assert.ok(conflicts.some((conflict) => conflict.content === "outside"));
  assert.equal(read("after"), "outside");
});

test("reject non-regular files, unsafe names, symlink ancestors, large or invalid text", (t) => {
  const baseline = workspace(t, []);
  for (const name of [
    "",
    ".",
    "..",
    "C:/tmp/file",
    "/abs",
    "ok/../../x",
    "a\\b",
    "a//b",
    "a/./b",
    "a\nb",
  ]) {
    assert.throws(() =>
      sync({ manifest: baseline, files: [file("x", name, "ignored")] }),
    );
  }
  fs.mkdirSync("real");
  fs.writeFileSync("real/source", "keep");
  fs.symlinkSync(
    path.resolve("real"),
    "other",
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.throws(() =>
    sync({
      manifest: baseline,
      files: [file("x", "other/source", "overwrite")],
    }),
  );
  assert.throws(() =>
    sync({ manifest: baseline, files: [file("x", "other", "overwrite")] }),
  );
  assert.equal(read("real/source"), "keep");
  fs.writeFileSync("bad", Buffer.from([0xff, 0xff]));
  assert.throws(() =>
    sync({ manifest: baseline, files: [file("x", "bad", "text")] }),
  );
  fs.truncateSync("bad", (4 << 20) + 1);
  assert.throws(
    () => sync({ manifest: baseline, files: [file("x", "bad", "text")] }),
    /RESOURCE_EXHAUSTED/,
  );
});
