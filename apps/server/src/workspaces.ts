import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool, PoolClient } from "pg";
import {
  createFileSchema,
  createWorkspaceSchema,
  deleteFileSchema,
  moveFileSchema,
  setMemberSchema,
  workspacesPath,
  type Workspace,
  type WorkspaceDetail,
  type WorkspaceFile,
  type WorkspaceMember,
} from "@weforge/protocol/workspaces";
import { sessionIdentity, sessionToken } from "./auth/store.ts";
import { transaction } from "./database.ts";
import { fail, sendJson, RequestError, readBody } from "./http.ts";
import { seedNodeTemplate } from "./node-template.ts";
import { workspaceArchive } from "./archive.ts";
import { fileHistory } from "./collab/versions.ts";
import { CollaborationJournal, type DocumentKey } from "./collab/journal.ts";

const uuid =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const pathPattern = new RegExp(
  `^${workspacesPath}(?:/(${uuid})(?:/(files|members|archive)(?:/(${uuid})/(move|delete|remove|history))?)?)?$`,
);
// Early collaboration deployments created memberships and documents without
// display names. Their immutable IDs remain a usable label in the explorer.
const selectWorkspace = `
  SELECT m.workspace_id AS id, COALESCE(w.name, m.workspace_id::text) AS name, m.role
  FROM weforge_collab.memberships m
  LEFT JOIN weforge_collab.workspaces w ON w.workspace_id = m.workspace_id
  WHERE m.user_id = $1`;

const fileFields = `file_id AS id, COALESCE(name, file_id::text) AS name,
  path_version::text AS "pathVersion", revision::text AS revision`;

// Directory names are implicit. Checking just the unique index on the full
// path would allow "src" and "src/main.ts" to be created concurrently.
async function checkPath(
  client: PoolClient,
  workspaceId: string,
  name: string,
  exceptId?: string,
) {
  const ancestors = [name];
  for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1))
    ancestors.push(name.slice(0, i));
  const conflict = await client.query(
    `SELECT 1 FROM weforge_collab.documents
     WHERE workspace_id = $1 AND NOT deleted AND file_id IS DISTINCT FROM $2
       AND (COALESCE(name, file_id::text) = ANY($3::text[])
         OR starts_with(COALESCE(name, file_id::text), $4 || '/'))
     LIMIT 1`,
    [workspaceId, exceptId, ancestors, name],
  );
  if (conflict.rowCount) throw new RequestError(409, "CONFLICT");
}

async function createFile(
  client: PoolClient,
  workspaceId: string,
  name: string,
) {
  await checkPath(client, workspaceId, name);
  const { rows } = await client.query<WorkspaceFile>(
    `INSERT INTO weforge_collab.documents (workspace_id, file_id, name)
     VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING RETURNING ${fileFields}`,
    [workspaceId, randomUUID(), name],
  );
  if (!rows.length) throw new RequestError(409, "CONFLICT");
  return rows[0];
}

async function changeFile(
  client: PoolClient,
  workspaceId: string,
  fileId: string,
  operation: string,
  body: unknown,
) {
  const parsed = (
    operation === "move" ? moveFileSchema : deleteFileSchema
  ).safeParse(body);
  if (!parsed.success) throw new RequestError(400, "INVALID_STATE");
  const ids = [workspaceId, fileId];
  const {
    rows: [current],
  } = await client.query<WorkspaceFile>(
    `SELECT ${fileFields} FROM weforge_collab.documents
     WHERE workspace_id = $1 AND file_id = $2 AND NOT deleted FOR UPDATE`,
    ids,
  );
  if (!current) throw new RequestError(404, "NOT_FOUND");
  if (current.pathVersion !== parsed.data.pathVersion)
    throw new RequestError(409, "CONFLICT");
  if ("revision" in parsed.data) {
    // The journal locks the same row for appends. Never delete an edit
    // committed after the caller last saw the file list.
    if (current.revision !== parsed.data.revision)
      throw new RequestError(409, "CONFLICT");
    await client.query(
      `UPDATE weforge_collab.documents SET deleted = true
       WHERE workspace_id = $1 AND file_id = $2`,
      ids,
    );
    return { deleted: current.id };
  }
  const { name } = parsed.data;
  if (name === current.name) return { file: current };
  await checkPath(client, workspaceId, name, fileId);
  const { rows } = await client.query<WorkspaceFile>(
    `UPDATE weforge_collab.documents
     SET name = $3, path_version = path_version + 1
     WHERE workspace_id = $1 AND file_id = $2 RETURNING ${fileFields}`,
    [...ids, name],
  );
  return { file: rows[0] };
}

async function createWorkspace(
  client: PoolClient,
  userId: string,
  body: unknown,
) {
  const parsed = createWorkspaceSchema.safeParse(body);
  if (!parsed.success) throw new RequestError(400, "INVALID_STATE");
  const workspace: Workspace = {
    id: randomUUID(),
    name: parsed.data.name,
    role: "owner",
  };
  await client.query(
    "INSERT INTO weforge_collab.workspaces (workspace_id, name) VALUES ($1, $2)",
    [workspace.id, workspace.name],
  );
  await client.query(
    "INSERT INTO weforge_collab.memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
    [workspace.id, userId],
  );
  await createFile(client, workspace.id, "README.md");
  if (parsed.data.template === "node")
    await seedNodeTemplate(client, workspace.id);
  return { workspace };
}

async function detail(
  client: PoolClient,
  workspace: Workspace,
  userId: string,
): Promise<WorkspaceDetail> {
  const files = await client.query<WorkspaceFile>(
    `SELECT ${fileFields}
     FROM weforge_collab.documents WHERE workspace_id = $1 AND NOT deleted
     ORDER BY name, file_id`,
    [workspace.id],
  );
  const members = await client.query<WorkspaceMember>(
    `SELECT u.user_id AS id, u.login, m.role FROM weforge_collab.memberships m
     JOIN weforge_collab.github_users u USING (user_id) WHERE m.workspace_id = $1
     ORDER BY (m.role = 'owner') DESC, lower(u.login), u.user_id`,
    [workspace.id],
  );
  return { workspace, userId, files: files.rows, members: members.rows };
}

async function setMember(
  client: PoolClient,
  workspaceId: string,
  body: unknown,
) {
  const parsed = setMemberSchema.safeParse(body);
  if (!parsed.success) throw new RequestError(400, "INVALID_STATE");
  const { login, role } = parsed.data;
  const { rows } = await client.query<{ user_id: string; login: string }>(
    "SELECT user_id, login FROM weforge_collab.github_users WHERE lower(login) = lower($1) LIMIT 2 FOR SHARE",
    [login],
  );
  if (!rows.length) throw new RequestError(404, "NOT_FOUND");
  // Distinct GitHub IDs can have the same last-seen login after a rename.
  if (rows.length !== 1) throw new RequestError(409, "CONFLICT");
  const updated = await client.query(
    `INSERT INTO weforge_collab.memberships AS m (workspace_id, user_id, role)
     VALUES ($1, $2, $3)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role
     WHERE m.role <> 'owner'`,
    [workspaceId, rows[0].user_id, role],
  );
  if (!updated.rowCount) throw new RequestError(409, "CONFLICT");
  return { member: { id: rows[0].user_id, login: rows[0].login, role } };
}

async function removeMember(
  client: PoolClient,
  workspaceId: string,
  userId: string,
) {
  const removed = await client.query<{ id: string }>(
    `DELETE FROM weforge_collab.memberships
     WHERE workspace_id = $1 AND user_id = $2 AND role <> 'owner'
     RETURNING user_id AS id`,
    [workspaceId, userId],
  );
  if (!removed.rowCount) throw new RequestError(404, "NOT_FOUND");
  return { removed: removed.rows[0].id };
}

export function createWorkspaceHandler(
  pool: Pool | undefined,
  origin: string | undefined,
  ensureReady?: (pool: Pool) => Promise<void>,
  workspaceChanged?: (workspaceId: string) => void,
  refreshDocument?: (key: DocumentKey) => void,
) {
  return async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const route = pathPattern.exec((request.url ?? "").split("?", 1)[0]);
    if (!route) return fail(response, 404, "NOT_FOUND");
    const [, workspaceId, resource, targetId, operation] = route;
    if (
      operation &&
      (resource === "archive" ||
        (resource === "members") !== (operation === "remove"))
    )
      return fail(response, 404, "NOT_FOUND");
    const write = request.method === "POST";
    const methods =
      operation === "history"
        ? ["GET", "POST"]
        : resource === "archive"
          ? ["GET"]
          : resource
            ? ["POST"]
            : workspaceId
              ? ["GET"]
              : ["GET", "POST"];
    if (!methods.includes(request.method ?? "")) {
      response.setHeader("Allow", methods.join(", "));
      return fail(response, 405, "METHOD_NOT_ALLOWED");
    }
    if (!pool || !origin) return fail(response, 503, "UNAVAILABLE");
    if (
      (write ||
        (resource === "archive" && request.headers.origin !== undefined)) &&
      request.headers.origin !== origin
    )
      return fail(response, 403, "FORBIDDEN");
    const token = sessionToken(request.headers.cookie);
    if (!token) return fail(response, 401, "FORBIDDEN");
    try {
      const body = write ? await readBody(request) : undefined;
      await ensureReady?.(pool);
      const result = await transaction(
        pool,
        write ? "write" : "snapshot",
        async (client) => {
          const user = await sessionIdentity(client, token, write);
          if (!user) throw new RequestError(401, "FORBIDDEN");
          if (!workspaceId) {
            if (write) return createWorkspace(client, user.id, body);
            const list = await client.query<Workspace>(
              selectWorkspace + " ORDER BY name, id",
              [user.id],
            );
            return { workspaces: list.rows };
          }
          const { rows } = await client.query<Workspace>(
            selectWorkspace +
              " AND m.workspace_id = $2" +
              (write ? " FOR SHARE OF m" : ""),
            [user.id, workspaceId],
          );
          const workspace = rows[0];
          if (!workspace) throw new RequestError(404, "NOT_FOUND");
          if (!resource) return detail(client, workspace, user.id);
          if (operation === "history") {
            const query = new URLSearchParams(request.url?.split("?")[1]);
            return fileHistory(
              client,
              new CollaborationJournal(pool),
              workspace,
              targetId.toLowerCase(),
              user,
              query,
              body,
            );
          }
          if (resource === "archive")
            return workspaceArchive(
              client,
              new CollaborationJournal(pool),
              workspace.id,
            );
          if (resource === "members") {
            if (workspace.role !== "owner")
              throw new RequestError(403, "FORBIDDEN");
            if (targetId) return removeMember(client, workspace.id, targetId);
            return setMember(client, workspaceId, body);
          }
          if (workspace.role === "viewer")
            throw new RequestError(403, "FORBIDDEN");
          // Use the canonical UUID returned by PostgreSQL, including for
          // existing memberships whose workspace has no metadata row.
          await client.query(
            "SELECT pg_advisory_xact_lock(hashtextextended('weforge_collab.files:' || $1, 0))",
            [workspace.id],
          );
          if (targetId)
            return changeFile(client, workspace.id, targetId, operation, body);
          const parsed = createFileSchema.safeParse(body);
          if (!parsed.success) throw new RequestError(400, "INVALID_STATE");
          return {
            file: await createFile(client, workspaceId, parsed.data.name),
          };
        },
      );
      if (operation === "history") {
        if ("restored" in result && typeof result.restored === "string")
          refreshDocument?.({
            workspaceId: workspaceId.toLowerCase(),
            fileId: targetId.toLowerCase(),
          });
      } else if (write && workspaceId)
        workspaceChanged?.(workspaceId.toLowerCase());
      if (Buffer.isBuffer(result)) {
        response.writeHead(200, {
          "Cache-Control": "no-store",
          "Content-Type": "application/zip",
          "Content-Disposition":
            'attachment; filename="weforge-' + workspaceId + '.zip"',
          "Content-Length": result.byteLength,
          "X-Content-Type-Options": "nosniff",
        });
        response.end(result);
        return;
      }
      sendJson(
        response,
        write && !operation && resource !== "members" ? 201 : 200,
        result,
      );
    } catch (error) {
      if (error instanceof RequestError)
        return fail(response, error.status, error.message);
      fail(response, 503, "UNAVAILABLE");
    }
  };
}
