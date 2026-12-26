// An isolated local playground. This entry point never connects to DATABASE_URL,
// creates an OAuth client, or exposes a Runner. Production does not load it.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { temporaryDatabase } from "./temporary-postgres.mjs";
import pg from "pg";
import sirv from "sirv";
import {
  createSession,
  readCookie,
  revokeSession,
  sessionIdentity,
  sessionToken,
} from "../apps/server/src/auth/store.ts";
import { migrateJournal } from "../apps/server/src/collab/journal.ts";
import { attachCollaboration } from "../apps/server/src/collab/socket.ts";
import { workspaceAccess } from "../apps/server/src/collab/access.ts";
import { createWorkspaceHandler } from "../apps/server/src/workspaces.ts";
import { transaction } from "../apps/server/src/database.ts";
import { seedNodeTemplate } from "../apps/server/src/node-template.ts";
import { fail, sendJson } from "../apps/server/src/http.ts";

const host = "127.0.0.1";
const port = Number(process.env.DEMO_PORT ?? "5188");
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error("DEMO_PORT must be between 1024 and 65535");
const origin = "http://" + host + ":" + port;
const cookieName = "weforge_demo_" + port;
const people = [
  { id: 1, login: "Mia", role: "owner" },
  { id: 2, login: "Leo", role: "editor" },
  { id: 3, login: "Sam", role: "viewer" },
];

async function seed(pool) {
  await transaction(pool, "write", async (client) => {
    const workspaceId = randomUUID();
    await client.query(
      "INSERT INTO weforge_collab.workspaces (workspace_id,name) VALUES ($1,'一起写代码')",
      [workspaceId],
    );
    for (const { id, login, role } of people) {
      const userId = randomUUID();
      await client.query(
        "INSERT INTO weforge_collab.github_users (user_id,github_id,login) VALUES ($1,$2,$3)",
        [userId, id, login],
      );
      await client.query(
        "INSERT INTO weforge_collab.memberships (workspace_id,user_id,role) VALUES ($1,$2,$3)",
        [workspaceId, userId, role],
      );
    }
    await client.query(
      "INSERT INTO weforge_collab.documents (workspace_id,file_id,name) VALUES ($1,$2,'README.md')",
      [workspaceId, randomUUID()],
    );
    await seedNodeTemplate(client, workspaceId);
  });
}

// Keep this instance's cookie separate from every normal development server,
// even when two ports share the same loopback hostname.
function limitToDemo(req) {
  if (
    req.headers.host !== new URL(origin).host ||
    (req.headers.origin && req.headers.origin !== origin) ||
    (req.headers["sec-fetch-site"] === "cross-site" &&
      req.headers["sec-fetch-mode"] !== "navigate")
  )
    return false;
  const demoCookie = readCookie(req.headers.cookie, cookieName);
  req.headers.cookie = demoCookie ? "weforge_session=" + demoCookie : "";
  return true;
}

async function launch() {
  console.log("正在创建独立的本地体验环境…");
  const db = await temporaryDatabase();
  let pool, server, closeSockets;
  let closing = false;
  async function stop() {
    if (closing) return;
    closing = true;
    closeSockets?.();
    server?.close();
    server?.closeAllConnections();
    await pool?.end();
    await db.stop();
    if (process.connected) process.disconnect();
  }
  try {
    pool = new pg.Pool({ connectionString: db.connectionString, max: 6 });
    pool.on("error", () => console.error("Demo database unavailable"));
    await migrateJournal(pool);
    await seed(pool);
    const handleWorkspace = createWorkspaceHandler(
      pool,
      origin,
      undefined,
      (id) => closeSockets?.workspaceChanged(id),
      (key) => closeSockets?.refresh(key),
    );
    const assets = sirv(
      fileURLToPath(new URL("../apps/web/dist", import.meta.url)),
      { single: true, etag: true },
    );
    server = createServer(async (req, res) => {
      if (!limitToDemo(req)) return fail(res, 403, "FORBIDDEN");
      const path = (req.url ?? "").split("?")[0];
      if (!path.startsWith("/api/")) return assets(req, res);
      try {
        const token = sessionToken(req.headers.cookie);
        if (path === "/api/v1/auth/session" && req.method === "GET") {
          const user = await sessionIdentity(pool, token);
          return sendJson(res, 200, {
            demo: true,
            user: user && { login: user.login },
          });
        }
        if (path === "/api/healthz")
          return sendJson(res, 200, { status: "ok" });
        if (path === "/api/readyz") {
          await pool.query("SELECT 1");
          return sendJson(res, 503, {
            status: "unavailable",
            checks: { database: true, runner: false },
          });
        }
        if (path.startsWith("/api/v1/auth/")) {
          if (req.method !== "POST" || req.headers.origin !== origin)
            return fail(res, 403, "FORBIDDEN");
          const person = people.find(
            (p) => path === "/api/v1/auth/demo/" + p.login,
          );
          const attrs = "; SameSite=Strict; HttpOnly; Path=/";
          res.setHeader("Cache-Control", "no-store");
          if (person) {
            const value = await createSession(pool, person, token);
            res.setHeader("Set-Cookie", cookieName + "=" + value + attrs);
            res.writeHead(303, { Location: "/" });
          } else if (path === "/api/v1/auth/logout") {
            await revokeSession(pool, token);
            res.setHeader("Set-Cookie", cookieName + "=; Max-Age=0" + attrs);
            res.writeHead(204);
          } else return fail(res, 404, "NOT_FOUND");
          return res.end();
        }
        if (path.endsWith("/runtime"))
          return sendJson(res, 200, { state: "disabled", demo: true });
        await handleWorkspace(req, res);
      } catch {
        fail(res, 503, "UNAVAILABLE");
      }
    });
    const check = workspaceAccess(pool);
    // Authenticate upgrades against the same isolated store as HTTP.
    server.on("upgrade", (req, socket) => {
      if (!limitToDemo(req) || req.headers.origin !== origin) socket.destroy();
    });
    closeSockets = attachCollaboration(server, pool, check);
    server.listen(port, host);
    await once(server, "listening");
    console.log("体验登录 " + origin + "/login");
    console.log(
      "使用两个独立的浏览器窗口（例如普通和隐私窗口）分别选择 Mia 与 Leo。按 Ctrl+C 退出，体验数据随之清空。",
    );
    if (process.send) {
      process.on("message", (m) => {
        if (m === "close") void stop();
      });
      process.on("disconnect", () => void stop());
      process.send("ready");
    }
    for (const sig of ["SIGINT", "SIGTERM"])
      process.once(sig, () => void stop());
  } catch (error) {
    await stop();
    throw error;
  }
}
await launch();
