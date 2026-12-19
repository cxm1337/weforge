import { Zip, ZipDeflate } from "fflate";
import type { PoolClient } from "pg";
import * as Y from "yjs";
import { filePathSchema } from "@weforge/protocol/workspaces";
import type { CollaborationJournal } from "./collab/journal.ts";
import { RequestError } from "./http.ts";

// Read a repeatable, authorized snapshot. No files or processes from a
// running container are consulted. Only committed text documents are included.
export async function workspaceArchive(
  client: PoolClient,
  journal: CollaborationJournal,
  workspaceId: string,
) {
  const { rows } = await client.query<{ id: string; name: string }>(
    `SELECT file_id AS id, COALESCE(name,file_id::text) AS name
       FROM weforge_collab.documents WHERE workspace_id=$1 AND NOT deleted
       ORDER BY file_id LIMIT 1025`,
    [workspaceId],
  );
  if (rows.length > 1024) throw new RequestError(413, "RESOURCE_EXHAUSTED");
  const chunks: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    chunks.push(chunk);
  });
  let bytes = 0;
  try {
    for (const { id, name } of rows) {
      if (!filePathSchema.safeParse(name).success)
        throw new RequestError(422, "INVALID_STATE");
      const state = await journal.recoverIn(client, {
        workspaceId,
        fileId: id,
      });
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, state.update);
        const content = Buffer.from(doc.getText("content").toString(), "utf8");
        bytes += content.byteLength;
        if (bytes > 16 * 1024 * 1024)
          throw new RequestError(413, "RESOURCE_EXHAUSTED");
        const entry = new ZipDeflate(name, { level: 1 });
        zip.add(entry);
        entry.push(content, true);
      } finally {
        doc.destroy();
      }
    }
    zip.end();
    return Buffer.concat(chunks);
  } finally {
    zip.terminate();
  }
}
