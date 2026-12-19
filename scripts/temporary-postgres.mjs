import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";

// Tests and the local demo must never operate on a configured project database.
export async function temporaryDatabase() {
  const host = "127.0.0.1";
  const probe = createServer();
  probe.listen(0, host);
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const user = "weforge_local";
  const password = randomBytes(24).toString("hex");
  const db = new EmbeddedPostgres({
    user,
    password,
    port,
    databaseDir: await mkdtemp(join(tmpdir(), "weforge-local-")),
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    postgresFlags: ["-h", host],
    persistent: false,
    authMethod: "scram-sha-256",
    autoRehydrateSymlinks: true,
    onLog: () => {},
    onError: () => console.error("Local database unavailable"),
  });
  await db.initialise();
  await db.start();
  return {
    connectionString: `postgresql://${user}:${password}@${host}:${port}/postgres`,
    stop: () => db.stop(),
  };
}
