import type { Pool, PoolClient } from "pg";
import type { WorkspaceRole } from "@weforge/protocol/workspaces";
import { sessionToken, tokenHash } from "../auth/store.ts";
import type { CollaborationAuthorizer } from "./socket.ts";

export async function roleByHash(
  db: Pool | PoolClient,
  workspaceId: string,
  hash: Buffer,
  lock = false,
) {
  // Lock both rows for the duration of a write, including idempotent replays.
  const result = await db.query<{ role: WorkspaceRole }>(
    `SELECT m.role FROM weforge_collab.sessions s
       JOIN weforge_collab.memberships m ON m.user_id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > clock_timestamp()
         AND m.workspace_id = $2
       ${lock ? "FOR SHARE OF s, m" : ""}`,
    [hash, workspaceId],
  );
  return result.rows[0]?.role ?? null;
}

export function workspaceAccess(pool: Pool): CollaborationAuthorizer {
  return async (request, key, client) => {
    const token = sessionToken(request.headers.cookie);
    return token
      ? roleByHash(client ?? pool, key.workspaceId, tokenHash(token), !!client)
      : null;
  };
}
