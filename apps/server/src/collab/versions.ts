import type { PoolClient } from "pg";
import * as Y from "yjs";
import {
  historyCommandSchema,
  historyRevision,
  type FileVersion,
  type Workspace,
  type VersionComparison,
  type VersionList,
} from "@weforge/protocol/workspaces";
import { RequestError } from "../http.ts";
import type { CollaborationJournal } from "./journal.ts";
import { replaceText } from "./replace-text.ts";

const limit = 1024 * 1024;
const table = "weforge_collab.file_versions";

// Writers already hold the document row lock. Keep exactly one version per
// revision, preserving named versions when backing up before a restore.
async function record(
  client: PoolClient,
  ids: string[],
  revision: string,
  content: string,
  kind: FileVersion["kind"],
  label: string,
  creator: string | null,
) {
  const result = await client.query(
    `INSERT INTO ${table} AS v (workspace_id,file_id,revision,content,kind,label,creator)
   VALUES ($1,$2,$3,$4,$5,$6,$7)
   ON CONFLICT (workspace_id,file_id,revision) DO UPDATE
   SET label=EXCLUDED.label, creator=EXCLUDED.creator, kind='manual',created_at=clock_timestamp()
   WHERE EXCLUDED.kind='manual' AND v.kind='auto'`,
    [...ids, revision, Buffer.from(content), kind, label, creator],
  );
  if (!result.rowCount && kind === "manual")
    throw new RequestError(409, "CONFLICT");
  await client.query(
    `DELETE FROM ${table} WHERE workspace_id=$1 AND file_id=$2 AND revision IN
    (SELECT revision FROM ${table} WHERE workspace_id=$1 AND file_id=$2 ORDER BY revision DESC OFFSET 50)`,
    ids,
  );
}

export async function saveCheckpointVersion(
  client: PoolClient,
  ids: string[],
  revision: string,
  update: Uint8Array,
) {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, update);
    const content = doc.getText("content").toString();
    if (Buffer.byteLength(content) <= limit)
      await record(client, ids, revision, content, "auto", "自动保存", null);
  } finally {
    doc.destroy();
  }
}

async function savedText(client: PoolClient, ids: string[], revision: string) {
  if (!historyRevision.safeParse(revision).success)
    throw new RequestError(400, "INVALID_STATE");
  const { rows } = await client.query<{ content: Buffer }>(
    `SELECT content FROM ${table}
 WHERE workspace_id=$1 AND file_id=$2 AND revision=$3`,
    [...ids, revision],
  );
  if (!rows.length) throw new RequestError(404, "NOT_FOUND");
  return rows[0].content.toString("utf8");
}

export async function fileHistory(
  client: PoolClient,
  journal: CollaborationJournal,
  workspace: Workspace,
  fileId: string,
  user: { id: string; login: string },
  query: URLSearchParams,
  body: unknown,
): Promise<
  VersionList | VersionComparison | { saved: string } | { restored: string }
> {
  const write = body !== undefined;
  if (write && workspace.role === "viewer")
    throw new RequestError(403, "FORBIDDEN");
  const ids = [workspace.id, fileId];
  const {
    rows: [row],
  } = await client.query<{ revision: string }>(
    `SELECT revision::text FROM weforge_collab.documents
   WHERE workspace_id=$1 AND file_id=$2 AND NOT deleted ${write ? "FOR UPDATE" : ""}`,
    ids,
  );
  if (!row) throw new RequestError(404, "NOT_FOUND");
  const currentRevision = row.revision;
  const revision = query.get("revision"),
    against = query.get("against");
  if (!write && revision === null) {
    if (against !== null) throw new RequestError(400, "INVALID_STATE");
    const { rows: versions } = await client.query<FileVersion>(
      `SELECT revision::text, label, creator, kind, created_at AS "createdAt" FROM ${table} v
    WHERE workspace_id=$1 AND file_id=$2 ORDER BY v.revision DESC LIMIT 50`,
      ids,
    );
    return { currentRevision, versions };
  }
  if (!write && revision !== null && against !== null) {
    return {
      currentRevision,
      original: await savedText(client, ids, revision),
      modified: await savedText(client, ids, against),
    };
  }
  const parsed = historyCommandSchema.safeParse(body);
  if (write) {
    if (!parsed.success) throw new RequestError(400, "INVALID_STATE");
    if (parsed.data.userId !== user.id)
      throw new RequestError(403, "FORBIDDEN");
    if (parsed.data.expectedRevision !== currentRevision)
      throw new RequestError(409, "CONFLICT");
  }
  const key = { workspaceId: workspace.id, fileId };
  const state = await journal.recoverIn(client, key);
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state.update);
    const content = doc.getText("content").toString();
    if (Buffer.byteLength(content) > limit)
      throw new RequestError(413, "RESOURCE_EXHAUSTED");
    if (!write && revision !== null)
      return {
        currentRevision,
        original: await savedText(client, ids, revision),
        modified: content,
      };
    if (!parsed.success) throw new RequestError(400, "INVALID_STATE");
    const command = parsed.data;
    if (command.action === "save") {
      await record(
        client,
        ids,
        currentRevision,
        content,
        "manual",
        command.label,
        user.login,
      );
      return { saved: currentRevision };
    }
    const target = await savedText(client, ids, command.revision);
    if (target === content) throw new RequestError(409, "CONFLICT");
    await record(
      client,
      ids,
      currentRevision,
      content,
      "backup",
      "还原前备份",
      user.login,
    );
    await replaceText(client, key, doc, target);
    const restored = (state.revision + 1n).toString();
    await record(
      client,
      ids,
      restored,
      target,
      "restore",
      "还原自 r" + command.revision,
      user.login,
    );
    return { restored };
  } finally {
    doc.destroy();
  }
}
