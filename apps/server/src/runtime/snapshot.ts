import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import * as Y from "yjs";
import type {
  ExternalChange,
  RuntimeConflict,
  RuntimeStatus,
} from "@weforge/protocol/runtime";
import type { CollaborationJournal, DocumentKey } from "../collab/journal.ts";
import { initialText } from "../node-template.ts";
import {
  RuntimeError,
  tooLarge,
  type SourceFile,
  type RunnerCommand,
} from "./runner.ts";

export type ImportSummary = Pick<
  RuntimeStatus,
  "imported" | "copies" | "restored"
>;
const limit = 4 * 1024 * 1024;
function digest(input: string) {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function conflictInfo(changes: ExternalChange[]): RuntimeConflict {
  const ordered = [...changes].sort(
    (a, b) =>
      a.id.localeCompare(b.id) || Number(!!a.untracked) - Number(!!b.untracked),
  );
  return {
    code: "CONFLICT",
    digest: digest(JSON.stringify(ordered)),
    files: ordered.map(({ name, deleted, untracked }) => ({
      name,
      deleted,
      untracked,
    })),
  };
}

function copyName(change: ExternalChange, files: Map<string, SourceFile>) {
  const suffix = change.name.split("/").at(-1)!;
  // A root-level copy is safe even if a parent has become a regular file.
  const short = Buffer.byteLength(suffix) <= 180 ? suffix : "file.txt";
  const prefix =
    "external-" +
    digest(change.id + "-" + change.name + "-" + change.content).slice(0, 12);
  for (let i = 0; ; i++) {
    const name = prefix + (i ? "-" + i : "") + "-" + short;
    const existing = [...files.values()].find(
      (f) => f.name === name || f.name.startsWith(name + "/"),
    );
    if (!existing) return name;
    if (existing.name === name && existing.content === change.content)
      return null;
  }
}

// Replace the visible text of the existing Y.Doc. Retain its causal history:
// an offline editor can still integrate its unacknowledged edits on reconnect.
async function importText(
  client: PoolClient,
  key: DocumentKey,
  doc: Y.Doc,
  content: string,
) {
  const text = doc.getText("content");
  doc.transact(() => {
    text.delete(0, text.length);
    text.insert(0, content);
  });
  const checkpoint = Buffer.from(Y.encodeStateAsUpdate(doc));
  const ids = [key.workspaceId, key.fileId];
  await client.query(
    `UPDATE weforge_collab.documents
       SET revision=revision+1, checkpoint_revision=revision+1, checkpoint=$3
       WHERE workspace_id=$1 AND file_id=$2`,
    [...ids, checkpoint],
  );
  // Receipts deliberately stay in place for offline update retries.
  await client.query(
    "DELETE FROM weforge_collab.updates WHERE workspace_id=$1 AND file_id=$2",
    ids,
  );
}

export class NeedsReview extends Error {}

export async function snapshot(
  client: PoolClient,
  journal: CollaborationJournal,
  workspaceId: string,
  changes: ExternalChange[] = [],
  automatic = false,
) {
  // The caller holds the tree lock used by create/move/delete. Lock the active
  // document rows in a fixed order so every file belongs to this snapshot.
  const { rows } = await client.query<{
    id: string;
    name: string;
    revision: string;
  }>(
    `SELECT file_id AS id, COALESCE(name,file_id::text) AS name, revision::text FROM weforge_collab.documents
     WHERE workspace_id=$1 AND NOT deleted ORDER BY file_id LIMIT 257 FOR UPDATE`,
    [workspaceId],
  );
  if (rows.length > 256) throw tooLarge();
  const external = new Map(changes.map((change) => [change.id, change]));
  if (
    automatic &&
    changes.some(
      (change) =>
        change.deleted ||
        change.untracked ||
        !rows.some(
          (row) =>
            row.id === change.id &&
            row.name === change.name &&
            row.revision === change.revision,
        ),
    )
  )
    throw new NeedsReview();
  if (external.size !== changes.length) {
    throw new RuntimeError(
      409,
      "PATH_CONFLICT",
      "原文件和移动目标都在终端改过。请先在终端将目标文件另存到其他路径，再重新同步。",
    );
  }
  const summary: ImportSummary = {};
  const files = new Map<string, SourceFile>();
  const accepted: NonNullable<RunnerCommand["accepted"]> = [];
  const refresh: DocumentKey[] = [];
  let size = 0;
  for (const { id, name } of rows) {
    const key = { workspaceId, fileId: id };
    const state = await journal.recoverIn(client, key);
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, state.update);
      const file: SourceFile = {
        id,
        name,
        revision: state.revision.toString(),
        content: doc.getText("content").toString(),
      };
      const other = external.get(id);
      if (other) {
        file.acceptDigest = other.deleted ? "deleted" : digest(other.content);
        if (other.deleted) {
          (summary.restored ??= []).push(name);
          external.delete(id);
        } else if (other.content === file.content) {
          external.delete(id);
        } else if (
          !other.untracked &&
          file.name === other.name &&
          file.revision === other.revision
        ) {
          await importText(client, key, doc, other.content);
          file.content = other.content;
          file.revision = (state.revision + 1n).toString();
          refresh.push(key);
          (summary.imported ??= []).push(name);
          external.delete(id);
        }
      }
      size += Buffer.byteLength(file.content);
      if (size > limit) throw tooLarge();
      files.set(id, file);
    } finally {
      doc.destroy();
    }
  }

  for (const change of external.values()) {
    if (!files.has(change.id))
      accepted.push({
        id: change.id,
        acceptDigest: change.deleted ? "deleted" : digest(change.content),
      });
    if (change.deleted) continue;
    const name = copyName(change, files);
    if (!name) continue;
    size += Buffer.byteLength(change.content);
    if (files.size >= 256 || size > limit) throw tooLarge();
    const id = randomUUID();
    await client.query(
      `INSERT INTO weforge_collab.documents (workspace_id,file_id,name,revision,checkpoint_revision,checkpoint)
       VALUES ($1,$2,$3,1,1,$4)`,
      [workspaceId, id, name, initialText(change.content)],
    );
    files.set(id, { id, name, revision: "1", content: change.content });
    (summary.copies ??= []).push(name);
  }
  return { files: [...files.values()], accepted, summary, refresh };
}
