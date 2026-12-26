import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Pool, PoolClient } from "pg";
import * as Y from "yjs";
import { saveCheckpointVersion } from "./versions.ts";
import { transaction } from "../database.ts";

export interface DocumentKey {
  workspaceId: string;
  fileId: string;
}

export interface SavedUpdate {
  updateId: string;
  revision: bigint;
  duplicate: boolean;
}

export interface RecoveryState {
  revision: bigint;
  update: Uint8Array;
}

type DocumentRow = {
  revision: string;
  checkpoint_revision: string;
  checkpoint: Buffer | null;
  deleted: boolean;
};

export class JournalError extends Error {
  readonly code:
    | "document_missing"
    | "document_deleted"
    | "update_id_conflict"
    | "invalid_update";

  constructor(code: JournalError["code"], options?: ErrorOptions) {
    super(code, options);
    this.name = "JournalError";
    this.code = code;
  }
}

export async function migrateJournal(pool: Pool): Promise<void> {
  const scripts = [
    "schema.sql",
    "file-tree.sql",
    "runtime.sql",
    "versions.sql",
  ];
  const sql = await Promise.all(
    scripts.map((name) => readFile(new URL(name, import.meta.url), "utf8")),
  );
  await pool.query(sql.join("\n"));
}

const checkpointInterval = 128n;
export const maxUpdateBytes = 1024 * 1024;

export class CollaborationJournal {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async create(key: DocumentKey): Promise<void> {
    const ids = [key.workspaceId, key.fileId];
    await transaction(this.#pool, "write", async (client) => {
      await client.query(
        `
        INSERT INTO weforge_collab.documents (workspace_id, file_id)
        VALUES ($1, $2)
        ON CONFLICT DO NOTHING
      `,
        ids,
      );
      await this.#document(client, ids, true);
    });
  }

  async append(
    key: DocumentKey,
    updateId: string,
    update: Uint8Array,
    authorize?: (client: PoolClient) => Promise<void>,
  ): Promise<SavedUpdate> {
    if (update.byteLength === 0 || update.byteLength > maxUpdateBytes) {
      throw new JournalError("invalid_update");
    }
    const ids = [key.workspaceId, key.fileId];
    // Freeze the request before awaiting a pool connection or the document lock.
    const bytes = Buffer.from(update);
    const digest = createHash("sha256").update(bytes).digest();

    return transaction(this.#pool, "write", async (client) => {
      await authorize?.(client);
      const document = await this.#document(client, ids, true);
      const receipt = (
        await client.query<{ revision: string; payload_sha256: Buffer }>(
          `
        SELECT revision, payload_sha256 FROM weforge_collab.receipts
        WHERE workspace_id = $1 AND file_id = $2 AND update_id = $3
      `,
          [...ids, updateId],
        )
      ).rows[0];
      if (receipt) {
        if (!receipt.payload_sha256.equals(digest))
          throw new JournalError("update_id_conflict");
        return {
          updateId,
          revision: BigInt(receipt.revision),
          duplicate: true,
        };
      }

      try {
        Y.decodeUpdate(bytes);
      } catch (cause) {
        throw new JournalError("invalid_update", { cause });
      }

      const revision = BigInt(document.revision) + 1n;
      const sqlRevision = revision.toString();
      await client.query(
        `
        INSERT INTO weforge_collab.updates (workspace_id, file_id, revision, update_bytes)
        VALUES ($1, $2, $3, $4)
      `,
        [...ids, sqlRevision, bytes],
      );
      await client.query(
        `
        INSERT INTO weforge_collab.receipts
            (workspace_id, file_id, update_id, revision, payload_sha256)
        VALUES ($1, $2, $3, $4, $5)
      `,
        [...ids, updateId, sqlRevision, digest],
      );
      await client.query(
        `
        UPDATE weforge_collab.documents SET revision = $3
        WHERE workspace_id = $1 AND file_id = $2
      `,
        [...ids, sqlRevision],
      );
      if (
        revision - BigInt(document.checkpoint_revision) >=
        checkpointInterval
      ) {
        await this.#checkpoint(client, ids, {
          ...document,
          revision: sqlRevision,
        });
      }
      return { updateId, revision, duplicate: false };
    });
  }

  async recover(key: DocumentKey): Promise<RecoveryState> {
    return transaction(this.#pool, "snapshot", (client) =>
      this.recoverIn(client, key),
    );
  }

  // A workspace snapshot must read every file in the same transaction.
  async recoverIn(
    client: PoolClient,
    key: DocumentKey,
  ): Promise<RecoveryState> {
    const ids = [key.workspaceId, key.fileId];
    const document = await this.#document(client, ids, false);
    return {
      revision: BigInt(document.revision),
      update: await this.#merge(client, ids, document),
    };
  }

  async compact(key: DocumentKey): Promise<bigint> {
    const ids = [key.workspaceId, key.fileId];
    return transaction(this.#pool, "write", async (client) => {
      const document = await this.#document(client, ids, true);
      const revision = BigInt(document.revision);
      if (document.revision === document.checkpoint_revision) return revision;

      await this.#checkpoint(client, ids, document);
      return revision;
    });
  }

  async #checkpoint(client: PoolClient, ids: string[], document: DocumentRow) {
    const checkpoint = await this.#merge(client, ids, document);
    // Parse the merged update before replacing the original log. Pending Yjs
    // updates are still valid here and can become visible after later appends.
    Y.decodeUpdate(checkpoint);
    if (
      BigInt(document.revision) - BigInt(document.checkpoint_revision) >=
      checkpointInterval
    )
      await saveCheckpointVersion(client, ids, document.revision, checkpoint);
    await client.query(
      `
        UPDATE weforge_collab.documents SET checkpoint_revision = $3, checkpoint = $4
        WHERE workspace_id = $1 AND file_id = $2
      `,
      [...ids, document.revision, Buffer.from(checkpoint)],
    );
    await client.query(
      `
        DELETE FROM weforge_collab.updates
        WHERE workspace_id = $1 AND file_id = $2 AND revision <= $3
      `,
      [...ids, document.revision],
    );
  }

  async tombstone(key: DocumentKey): Promise<void> {
    const ids = [key.workspaceId, key.fileId];
    await transaction(this.#pool, "write", async (client) => {
      const result = await client.query(
        `
        UPDATE weforge_collab.documents SET deleted = true
        WHERE workspace_id = $1 AND file_id = $2
      `,
        ids,
      );
      if (result.rowCount === 0) throw new JournalError("document_missing");
    });
  }

  async #document(
    client: PoolClient,
    ids: string[],
    lock: boolean,
  ): Promise<DocumentRow> {
    const row = (
      await client.query<DocumentRow>(
        `
      SELECT revision, checkpoint_revision, checkpoint, deleted
      FROM weforge_collab.documents
      WHERE workspace_id = $1 AND file_id = $2
      ${lock ? "FOR UPDATE" : ""}
    `,
        ids,
      )
    ).rows[0];
    if (!row) throw new JournalError("document_missing");
    if (row.deleted) throw new JournalError("document_deleted");
    return row;
  }

  async #merge(
    client: PoolClient,
    ids: string[],
    document: DocumentRow,
  ): Promise<Uint8Array> {
    const rows = (
      await client.query<{ revision: string; update_bytes: Buffer }>(
        `
      SELECT revision, update_bytes FROM weforge_collab.updates
      WHERE workspace_id = $1 AND file_id = $2 AND revision > $3 AND revision <= $4
      ORDER BY revision
    `,
        [...ids, document.checkpoint_revision, document.revision],
      )
    ).rows;
    let observedRevision = BigInt(document.checkpoint_revision);
    const updates: Uint8Array[] = document.checkpoint
      ? [document.checkpoint]
      : [];
    for (const row of rows) {
      if (BigInt(row.revision) !== ++observedRevision)
        throw new Error("Document journal has a gap");
      updates.push(row.update_bytes);
    }
    if (observedRevision !== BigInt(document.revision))
      throw new Error("Document journal is incomplete");
    return Y.mergeUpdates(updates);
  }
}
