import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { Pool, type PoolClient } from "pg";
import * as Y from "yjs";
import { transaction } from "../src/database.ts";
import {
  CollaborationJournal,
  JournalError,
  migrateJournal,
} from "../src/collab/journal.ts";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString)
  throw new Error("Set TEST_DATABASE_URL to a test database");

const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
const journal = new CollaborationJournal(pool);

const workspaceId = randomUUID();

before(async () => {
  await Promise.all([migrateJournal(pool), migrateJournal(pool)]);
});

after(async () => {
  try {
    await pool.query(
      "DELETE FROM weforge_collab.receipts WHERE workspace_id = $1",
      [workspaceId],
    );
    await pool.query(
      "DELETE FROM weforge_collab.updates WHERE workspace_id = $1",
      [workspaceId],
    );
    await pool.query(
      "DELETE FROM weforge_collab.documents WHERE workspace_id = $1",
      [workspaceId],
    );
  } finally {
    await pool.end();
  }
});

async function newDocument() {
  const key = { workspaceId, fileId: randomUUID() };
  await journal.create(key);
  return key;
}

function edit(doc: Y.Doc, apply: (text: Y.Text) => void): Uint8Array {
  const updates: Uint8Array[] = [];
  const capture = (update: Uint8Array) => updates.push(update);
  doc.on("update", capture);
  try {
    doc.transact(() => apply(doc.getText("content")));
  } finally {
    doc.off("update", capture);
  }
  assert.equal(updates.length, 1);
  return updates[0]!;
}

function textFrom(update: Uint8Array): string {
  const restored = new Y.Doc();
  Y.applyUpdate(restored, update);
  return restored.getText("content").toString();
}

test("a lost ack can be retried after compaction and with a fresh service connection", async () => {
  const key = await newDocument();
  const updateId = randomUUID();
  const bytes = edit(new Y.Doc(), (text) => text.insert(0, "saved"));
  await journal.append(key, updateId, bytes); // The client never receives this result.
  assert.equal(await journal.compact(key), 1n);

  const newPool = new Pool({ connectionString });
  try {
    const restarted = new CollaborationJournal(newPool);
    const restored = await restarted.recover(key);
    assert.equal(restored.revision, 1n);
    assert.equal(textFrom(restored.update), "saved");
    assert.deepEqual(await restarted.append(key, updateId, bytes), {
      updateId,
      revision: 1n,
      duplicate: true,
    });
    await assert.rejects(
      restarted.append(
        key,
        updateId,
        edit(new Y.Doc(), (text) => text.insert(0, "different")),
      ),
      { code: "update_id_conflict" },
    );
    const removed = await newPool.query(
      `
      SELECT count(*) FROM weforge_collab.updates WHERE workspace_id = $1 AND file_id = $2
    `,
      [key.workspaceId, key.fileId],
    );
    assert.equal(removed.rows[0].count, "0");
  } finally {
    await newPool.end();
  }
});

test("compaction preserves pending inserts and deletes before their original insert arrives", async () => {
  const key = await newDocument();
  const client = new Y.Doc();
  const first = edit(client, (text) => text.insert(0, "abc"));
  const second = edit(client, (text) => text.insert(3, "d"));
  const deletion = edit(client, (text) => text.delete(1, 2));
  await journal.append(key, randomUUID(), deletion);
  await journal.append(key, randomUUID(), second);
  await journal.compact(key);
  assert.equal(textFrom((await journal.recover(key)).update), "");
  await journal.append(key, randomUUID(), first);
  const restored = await journal.recover(key);
  assert.equal(restored.revision, 3n);
  assert.equal(textFrom(restored.update), "ad");
  assert.equal(textFrom(restored.update), client.getText("content").toString());
});

test("normal writes checkpoint a full batch and keep retry receipts", async () => {
  const key = await newDocument();
  const doc = new Y.Doc();
  const firstId = randomUUID();
  const first = edit(doc, (text) => text.insert(0, "a"));
  await journal.append(key, firstId, first);
  for (let i = 1; i <= 128; i++) {
    const update = edit(doc, (text) => text.insert(text.length, "b"));
    await journal.append(key, randomUUID(), update);
  }
  const rows = await pool.query(
    "SELECT revision FROM weforge_collab.updates WHERE workspace_id = $1 AND file_id = $2",
    [key.workspaceId, key.fileId],
  );
  assert.deepEqual(rows.rows, [{ revision: "129" }]);
  const versions = await pool.query(
    "SELECT revision,kind,content FROM weforge_collab.file_versions WHERE workspace_id=$1 AND file_id=$2",
    [key.workspaceId, key.fileId],
  );
  assert.deepEqual(versions.rows, [
    {
      revision: "128",
      kind: "auto",
      content: Buffer.from("a" + "b".repeat(127)),
    },
  ]);
  assert.equal(
    textFrom((await journal.recover(key)).update),
    doc.getText("content").toString(),
  );
  assert.deepEqual(await journal.append(key, firstId, first), {
    updateId: firstId,
    revision: 1n,
    duplicate: true,
  });
});

test("concurrent append, duplicate and compaction retain a contiguous recovery snapshot", async () => {
  const key = await newDocument();
  const clientA = new Y.Doc();
  const clientB = new Y.Doc();
  const a = edit(clientA, (text) => text.insert(0, "Alice"));
  const b = edit(clientB, (text) => text.insert(0, "Bob"));
  const idA = randomUUID();
  const [one, two, three] = await Promise.all([
    journal.append(key, idA, a),
    journal.append(key, randomUUID(), b),
    journal.append(key, idA, a),
    journal.compact(key),
    journal.recover(key),
  ]);
  assert.equal(one.revision, three.revision);
  assert.notEqual(one.duplicate, three.duplicate);
  assert.deepEqual([one.revision, two.revision].sort(), [1n, 2n]);
  const restored = await journal.recover(key);
  Y.applyUpdate(clientA, b);
  Y.applyUpdate(clientB, a);
  assert.equal(restored.revision, 2n);
  assert.equal(
    textFrom(restored.update),
    clientA.getText("content").toString(),
  );
  assert.equal(
    textFrom(restored.update),
    clientB.getText("content").toString(),
  );
});

test("API startup on an up-to-date schema need not wait for a recovery snapshot", async () => {
  const startup = new Pool({ connectionString, lock_timeout: 5_000 });
  try {
    await transaction(pool, "snapshot", async (reader) => {
      // Keep the same table lock as a recovery paused after reading metadata.
      await reader.query(
        "SELECT revision FROM weforge_collab.documents LIMIT 0",
      );
      await migrateJournal(startup);
    });
  } finally {
    await startup.end();
  }
});

test("schema checks do not block active writers or take index-build locks on existing tables", async () => {
  const startup = new Pool({ connectionString, lock_timeout: 1500 });
  try {
    await transaction(pool, "write", async (writer) => {
      // Simulate an in-flight import. These are the table locks acquired by
      // normal DML. Reissuing CREATE INDEX IF NOT EXISTS still conflicts.
      await writer.query(`LOCK TABLE weforge_collab.runtime_operations,
        weforge_collab.documents, weforge_collab.memberships,
        weforge_collab.sessions, weforge_collab.oauth_attempts IN ROW EXCLUSIVE MODE`);
      await migrateJournal(startup);
    });
  } finally {
    await startup.end();
  }
});

test("recovery keeps its original snapshot while compaction removes the rows it needs", async () => {
  const key = await newDocument();
  const doc = new Y.Doc();
  await journal.append(
    key,
    randomUUID(),
    edit(doc, (text) => text.insert(0, "original")),
  );

  const recoveryPool = new Pool({ connectionString });
  const metadataRead = Promise.withResolvers<void>();
  const resumeRecovery = Promise.withResolvers<void>();
  const connect = recoveryPool.connect.bind(
    recoveryPool,
  ) as () => Promise<PoolClient>;
  // Pause only the recovery connection, after it has read document metadata.
  // Compaction and appends still run through real PostgreSQL transactions.
  recoveryPool.connect = (async () => {
    const client = await connect();
    const query = client.query.bind(client);
    client.query = (async (sql: string, parameters?: unknown[]) => {
      const result = await query(sql, parameters);
      if (sql.includes("FROM weforge_collab.documents")) {
        metadataRead.resolve();
        await resumeRecovery.promise;
      }
      return result;
    }) as PoolClient["query"];
    return client;
  }) as Pool["connect"];

  const recovery = new CollaborationJournal(recoveryPool).recover(key);
  try {
    await Promise.race([metadataRead.promise, recovery]);
    assert.equal(await journal.compact(key), 1n);
    await journal.append(
      key,
      randomUUID(),
      edit(doc, (text) => text.insert(text.length, " updated")),
    );
    resumeRecovery.resolve();

    const original = await recovery;
    assert.equal(original.revision, 1n);
    assert.equal(textFrom(original.update), "original");
    const newest = await journal.recover(key);
    assert.equal(newest.revision, 2n);
    assert.equal(textFrom(newest.update), "original updated");
  } finally {
    resumeRecovery.resolve();
    await Promise.allSettled([recovery]);
    await recoveryPool.end();
  }
});

test("a commit-time failure leaves no receipt, revision or update", async () => {
  const key = await newDocument();
  const updateId = randomUUID();
  const bytes = edit(new Y.Doc(), (text) => text.insert(0, "retry"));
  // A deferred constraint in this session's temporary table fails at COMMIT.
  // Allow a fresh connection to retry the same update after the failed transaction.
  const failingPool = new Pool({ connectionString, max: 1 });
  try {
    const client = await failingPool.connect();
    try {
      await client.query(`
        CREATE TEMP TABLE require_value (id int PRIMARY KEY);
        CREATE TEMP TABLE deferred_check (
          id int REFERENCES require_value (id) DEFERRABLE INITIALLY DEFERRED
        );
      `);
      const query = client.query.bind(client);
      client.query = (async (sql: string, values?: unknown[]) => {
        if (sql === "COMMIT")
          await query("INSERT INTO deferred_check VALUES (1)");
        return query(sql, values);
      }) as PoolClient["query"];
    } finally {
      client.release();
    }
    const failingJournal = new CollaborationJournal(failingPool);
    await assert.rejects(failingJournal.append(key, updateId, bytes), {
      code: "23503",
    });
    const restored = await journal.recover(key);
    assert.equal(restored.revision, 0n);
    assert.equal(textFrom(restored.update), "");
  } finally {
    await failingPool.end();
  }
  assert.deepEqual(await journal.append(key, updateId, bytes), {
    updateId,
    revision: 1n,
    duplicate: false,
  });
});

test("invalid bytes and writes after tombstoning never advance the document", async () => {
  const key = await newDocument();
  const updateId = randomUUID();
  await assert.rejects(journal.append(key, updateId, Uint8Array.of(255)), {
    code: "invalid_update",
  });
  assert.equal((await journal.recover(key)).revision, 0n);
  await journal.tombstone(key);
  const bytes = edit(new Y.Doc(), (text) => text.insert(0, "too late"));
  await assert.rejects(journal.append(key, updateId, bytes), {
    code: "document_deleted",
  });
  await assert.rejects(journal.create(key), JournalError);
  await assert.rejects(journal.recover(key), { code: "document_deleted" });
});
