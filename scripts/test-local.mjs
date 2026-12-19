import { spawn } from "node:child_process";
import { once } from "node:events";
import { temporaryDatabase } from "./temporary-postgres.mjs";

const db = await temporaryDatabase();
try {
  const tests = process.argv.slice(2);
  const child = spawn(
    process.execPath,
    [
      "--test",
      ...(tests.length
        ? tests
        : ["apps/server/test/*.test.ts", "apps/web/test/*.test.ts"]),
    ],
    {
      env: { ...process.env, TEST_DATABASE_URL: db.connectionString },
      stdio: "inherit",
      windowsHide: true,
    },
  );
  const [code] = await once(child, "exit");
  process.exitCode = code ?? 1;
} finally {
  await db.stop();
}
