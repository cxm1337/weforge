// Executed by the isolated node:24-alpine helper with an otherwise idle
// volume. Only the JSON request comes from stdin, never JavaScript source.
const fs = require("node:fs");
const { createHash, randomUUID } = require("node:crypto");
const { dirname } = require("node:path").posix;

const limit = 4 << 20;
const deleted = "deleted";
const digest = (data) => createHash("sha256").update(data).digest("hex");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function fail(code = "INVALID_STATE") {
  throw new Error(code);
}

function checkName(name) {
  if (
    !name ||
    name.startsWith("/") ||
    /^[A-Za-z]:|[\\\p{Cc}]/u.test(name) ||
    name.split("/").some((part) => !part || part === "." || part === "..")
  )
    fail();
}

function stat(name) {
  const s = fs.lstatSync(name, { throwIfNoEntry: false });
  if (s && !s.isDirectory() && !s.isFile()) fail();
  return s;
}

function read(name, replacedParents) {
  // The Runner freezes all live terminal containers before the scan.
  // Never follow a link, including links in intermediate components.
  let parent = "";
  for (const part of name.split("/").slice(0, -1)) {
    parent = parent ? parent + "/" + part : part;
    const s = stat(parent);
    if (!s || (s.isFile() && replacedParents.has(parent))) return;
    if (!s.isDirectory()) fail();
  }
  const s = stat(name);
  if (!s) return;
  if (s.isDirectory()) return { directory: true };
  if (s.size > limit) fail("RESOURCE_EXHAUSTED");
  const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const data = fs.readFileSync(fd);
    return { digest: digest(data), content: decoder.decode(data) };
  } finally {
    fs.closeSync(fd);
  }
}

// A moved/deleted subtree may be replaced by a file, but only when
// every entry in the subtree belonged to the old manifest.
function checkDirectory(name, retired, parents) {
  if (!parents.has(name)) fail();
  for (const child of fs.readdirSync(name)) {
    const file = name + "/" + child;
    if (stat(file).isDirectory()) checkDirectory(file, retired, parents);
    else if (!retired.has(file)) fail();
  }
}

function synchronize({ manifest, files, accepted = [] }) {
  const previous = new Map(manifest.map((f) => [f.name, f]));
  const next = new Map(
    (files ?? []).map((f) => [f.name, { ...f, digest: digest(f.content) }]),
  );
  const targets = new Map([...next.values()].map((f) => [f.id, f]));
  const removed = new Map((accepted ?? []).map((a) => [a.id, a.acceptDigest]));
  const retired = new Set(
    [...previous.keys()].filter((name) => !next.has(name)),
  );
  const parents = new Set();
  for (const name of [...previous.keys(), ...next.keys()]) checkName(name);
  for (const name of retired) {
    for (let p = dirname(name); p !== "."; p = dirname(p)) parents.add(p);
  }

  // The Runner can lose the response after a move completed but before it
  // persisted the new manifest. A fully applied tree needs no further work.
  if (
    files &&
    retired.size &&
    [...next.values()].every(
      (f) => read(f.name, retired)?.digest === f.digest,
    ) &&
    [...retired].every((name) => {
      const actual = read(name, next);
      return (
        !actual ||
        (actual.directory &&
          [...next.keys()].some((target) => target.startsWith(name + "/")))
      );
    })
  )
    return { files: [] };

  const changes = [];
  const writes = [];
  const deletes = [];
  let size = 0;
  function changed({ id, name, revision }, actual, untracked = false) {
    const content = actual?.content ?? "";
    size += Buffer.byteLength(content);
    if (size > limit || changes.length === 256) fail("RESOURCE_EXHAUSTED");
    changes.push({
      id,
      name,
      revision: untracked ? "0" : revision,
      content,
      ...(untracked && { untracked: true }),
      ...(!actual && { deleted: true }),
    });
  }

  // Check all files before writing any. Even an explicit conflict resolution
  // is valid only for the precise bytes the user inspected.
  for (const [name, old] of previous) {
    const actual = read(name, new Set());
    if (actual?.directory) fail();
    const seen = actual?.digest ?? deleted;
    const target = targets.get(old.id);
    const wanted = next.get(name);
    if (
      seen !== old.digest &&
      !(files && !actual && !target) &&
      seen !== wanted?.digest &&
      seen !== target?.digest &&
      seen !== (target?.acceptDigest ?? removed.get(old.id))
    )
      changed(old, actual);
    if (wanted && wanted.digest !== seen) writes.push(wanted);
    if (!wanted && actual) deletes.push(name);
  }
  if (!files) return { files: changes };
  for (const [name, target] of next) {
    if (previous.has(name)) continue;
    const actual = read(name, retired);
    if (actual?.directory) checkDirectory(name, retired, parents);
    if (actual?.digest === target.digest) continue;
    if (actual?.digest && actual.digest !== target.acceptDigest) {
      changed(target, actual, true);
    }
    writes.push(target);
  }
  if (changes.length) return { files: changes };

  // Stage all contents on this volume, then atomically replace each file.
  // Untracked neighbors and nonempty directories are never recursively removed.
  const staged = new Map();
  try {
    for (const { name, content } of writes) {
      const temporary = ".weforge-" + randomUUID();
      const fd = fs.openSync(temporary, "wx", 0o644);
      staged.set(name, temporary);
      try {
        fs.writeFileSync(fd, content);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    for (const name of deletes) fs.unlinkSync(name);
    for (const dir of [...parents].sort((a, b) => b.length - a.length)) {
      try {
        fs.rmdirSync(dir);
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code))
          throw error;
      }
    }
    for (const [name, tmp] of staged) {
      fs.mkdirSync(dirname(name), { recursive: true });
      fs.renameSync(tmp, name);
      staged.delete(name);
    }
    return { files: [] };
  } finally {
    for (const tmp of staged.values()) fs.unlinkSync(tmp);
  }
}

if (module.parent) {
  module.exports = synchronize;
} else {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    input += chunk;
    if (!input.endsWith("\n")) return;
    process.stdin.pause();
    let result;
    try {
      result = synchronize(JSON.parse(input));
    } catch (error) {
      const full = ["ENOSPC", "EDQUOT", "EFBIG"].includes(error.code);
      result = {
        code:
          full || error.message === "RESOURCE_EXHAUSTED"
            ? "RESOURCE_EXHAUSTED"
            : "INVALID_STATE",
      };
    }
    process.stdout.write(JSON.stringify(result), () => process.exit(0));
  });
}
