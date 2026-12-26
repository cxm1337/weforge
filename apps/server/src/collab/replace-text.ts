import type { PoolClient } from "pg";
import * as Y from "yjs";
import type { DocumentKey } from "./journal.ts";

// Replace the visible text of the existing Y.Doc. Retain its causal history:
// an offline editor can still integrate its unacknowledged edits on reconnect.
export async function replaceText(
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
