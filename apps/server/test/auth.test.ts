import assert from "node:assert/strict";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, test, type TestContext } from "node:test";
import { Pool } from "pg";
import { createAuthHandler } from "../src/auth/http.ts";
import { githubMember } from "../src/auth/github.ts";
import { workspaceAccess } from "../src/collab/access.ts";
import { migrateJournal } from "../src/collab/journal.ts";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString)
  throw new Error("Set TEST_DATABASE_URL to a test database");
const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000 });
before(() => migrateJournal(pool));
after(() => pool.end());

const prefix = "/api/v1/auth";
const browserOrigin = "https://weforge.example";
const githubOrg = "weforge-test";
const clientId = "test-client";
const clientSecret = "test-secret";
const accessToken = "test-provider-token";
const digest = (value: string) => createHash("sha256").update(value).digest();

async function fixture(t: TestContext) {
  const githubId = randomInt(1, 2 ** 47);
  const workspaceId = randomUUID();
  const fileId = randomUUID();
  const stateHashes: Buffer[] = [];
  let membershipStatus = 200;
  let membershipState = "active";
  let membershipHeaders: HeadersInit = {};
  let challenge = "";
  let exchanges = 0;
  const provider: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.href === "https://github.com/login/oauth/access_token") {
      exchanges++;
      const body = await request.text();
      const params = request.headers.get("content-type")?.includes("json")
        ? new URLSearchParams(JSON.parse(body))
        : new URLSearchParams(body);
      assert.equal(request.method, "POST");
      assert.equal(params.get("client_id"), clientId);
      assert.equal(params.get("client_secret"), clientSecret);
      assert.equal(params.get("code"), "test-code");
      assert.equal(
        params.get("redirect_uri"),
        browserOrigin + prefix + "/github/callback",
      );
      assert.equal(
        digest(params.get("code_verifier")!).toString("base64url"),
        challenge,
      );
      return Response.json({
        access_token: accessToken,
        token_type: "bearer",
        scope: "read:org",
      });
    }
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(request.headers.get("Authorization"), "Bearer " + accessToken);
    if (url.pathname === "/user")
      return Response.json({ id: githubId, login: "contributor" });
    assert.equal(url.pathname, "/user/memberships/orgs/" + githubOrg);
    return Response.json(
      { state: membershipState, organization: { login: githubOrg } },
      { status: membershipStatus, headers: membershipHeaders },
    );
  };
  const handle = createAuthHandler(
    pool,
    { clientId, clientSecret, organization: githubOrg, origin: browserOrigin },
    provider,
  );
  const authorize = workspaceAccess(pool);
  const server = createServer(async (request, response) => {
    if (request.url === "/test-access") {
      const role = await authorize(request, { workspaceId, fileId });
      response.end(JSON.stringify(role));
      return;
    }
    await handle(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.query(
      "DELETE FROM weforge_collab.memberships WHERE workspace_id = $1",
      [workspaceId],
    );
    await pool.query(
      "DELETE FROM weforge_collab.sessions WHERE user_id IN (SELECT user_id FROM weforge_collab.github_users WHERE github_id = $1)",
      [githubId],
    );
    await pool.query(
      "DELETE FROM weforge_collab.github_users WHERE github_id = $1",
      [githubId],
    );
    for (const hash of stateHashes) {
      await pool.query(
        "DELETE FROM weforge_collab.oauth_attempts WHERE state_hash = $1",
        [hash],
      );
    }
  });
  const request = (path: string, options: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${address.port}` + path, {
      redirect: "manual",
      ...options,
    });
  async function start() {
    const login = await request(prefix + "/github");
    assert.ok([302, 303].includes(login.status));
    const redirect = new URL(login.headers.get("location")!);
    assert.equal(
      redirect.origin + redirect.pathname,
      "https://github.com/login/oauth/authorize",
    );
    assert.equal(redirect.searchParams.get("scope"), "read:org");
    assert.equal(redirect.searchParams.get("code_challenge_method"), "S256");
    challenge = redirect.searchParams.get("code_challenge")!;
    const state = redirect.searchParams.get("state")!;
    assert.ok(challenge && state);
    stateHashes.push(digest(state));
    const cookie = login.headers.getSetCookie()[0];
    assert.match(cookie, /; HttpOnly/i);
    assert.match(cookie, /; Secure/i);
    assert.match(cookie, /; SameSite=Lax/i);
    return { state, cookie: cookie.split(";", 1)[0] };
  }
  function callback(state: string, cookie: string) {
    return request(
      prefix +
        "/github/callback?code=test-code&state=" +
        encodeURIComponent(state),
      { headers: { cookie } },
    );
  }
  return {
    request,
    start,
    callback,
    workspaceId,
    githubId,
    exchanges: () => exchanges,
    membership(status: number, state: string, headers: HeadersInit = {}) {
      membershipHeaders = headers;
      membershipStatus = status;
      membershipState = state;
    },
  };
}

test("an active member obtains a revocable session after browser-bound PKCE login", async (t) => {
  const f = await fixture(t);
  const anonymous = await f.request(prefix + "/session");
  assert.equal(anonymous.status, 200);
  assert.deepEqual(await anonymous.json(), { user: null });
  const { state, cookie } = await f.start();
  const loggedIn = await f.callback(state, cookie);
  assert.ok([302, 303].includes(loggedIn.status));
  assert.equal(
    new URL(loggedIn.headers.get("location")!, browserOrigin).href,
    browserOrigin + "/",
  );
  const sessionCookie = loggedIn.headers
    .getSetCookie()
    .find((item) => item.startsWith("weforge_session="));
  assert.ok(sessionCookie);
  assert.match(sessionCookie, /; HttpOnly/i);
  assert.match(sessionCookie, /; Secure/i);
  const headers = { cookie: sessionCookie.split(";", 1)[0] };
  assert.deepEqual(
    await (await f.request(prefix + "/session", { headers })).json(),
    { user: { login: "contributor" } },
  );
  await pool.query(
    "INSERT INTO weforge_collab.memberships(workspace_id,user_id,role) SELECT $1,user_id,'viewer' FROM weforge_collab.github_users WHERE github_id=$2",
    [f.workspaceId, f.githubId],
  );
  assert.equal(
    await (await f.request("/test-access", { headers })).json(),
    "viewer",
  );
  assert.equal((await f.callback(state, cookie)).status, 400);
  assert.equal(f.exchanges(), 1);
  const logout = (origin: string) =>
    f.request(prefix + "/logout", {
      method: "POST",
      headers: { ...headers, origin },
    });
  assert.equal((await logout("https://unrelated.example")).status, 403);
  assert.equal(
    await (await f.request("/test-access", { headers })).json(),
    "viewer",
  );
  assert.ok((await logout(browserOrigin)).ok);
  assert.deepEqual(
    await (await f.request(prefix + "/session", { headers })).json(),
    { user: null },
  );
  assert.equal(
    await (await f.request("/test-access", { headers })).json(),
    null,
  );
});

test("an expired session loses its login and workspace access", async (t) => {
  const f = await fixture(t);
  const attempt = await f.start();
  const response = await f.callback(attempt.state, attempt.cookie);
  const session = response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith("weforge_session="));
  assert.ok(session);
  const headers = { cookie: session.split(";", 1)[0] };
  await pool.query(
    "INSERT INTO weforge_collab.memberships(workspace_id,user_id,role) SELECT $1,user_id,'viewer' FROM weforge_collab.github_users WHERE github_id=$2",
    [f.workspaceId, f.githubId],
  );
  assert.equal(
    await (await f.request("/test-access", { headers })).json(),
    "viewer",
  );
  const expired = await pool.query(
    "UPDATE weforge_collab.sessions SET expires_at = now() - interval '1 second' WHERE user_id = (SELECT user_id FROM weforge_collab.github_users WHERE github_id = $1)",
    [f.githubId],
  );
  assert.equal(expired.rowCount, 1);
  assert.deepEqual(
    await (await f.request(prefix + "/session", { headers })).json(),
    { user: null },
  );
  assert.equal(
    await (await f.request("/test-access", { headers })).json(),
    null,
  );
});

test("unbound and expired login attempts cannot exchange an authorization code", async (t) => {
  const f = await fixture(t);
  const first = await f.start();
  const second = await f.start();
  assert.equal((await f.callback(first.state, second.cookie)).status, 400);
  await pool.query(
    "UPDATE weforge_collab.oauth_attempts SET expires_at=now()-interval '1 second' WHERE state_hash=$1",
    [digest(second.state)],
  );
  assert.equal((await f.callback(second.state, second.cookie)).status, 400);
  assert.equal(f.exchanges(), 0);
});

test("absent or pending membership and upstream failure cannot issue a session", async (t) => {
  const f = await fixture(t);
  for (const [status, state, expected] of [
    [403, "restricted", 403],
    [404, "missing", 403],
    [200, "pending", 403],
    [503, "unknown", 503],
  ] as const) {
    f.membership(status, state);
    const attempt = await f.start();
    const result = await f.callback(attempt.state, attempt.cookie);
    assert.equal(result.status, expected);
    assert.ok(
      !result.headers
        .getSetCookie()
        .some((header) => /^weforge_session=[0-9a-f]/i.test(header)),
    );
    assert.ok(!(await result.text()).includes(accessToken));
  }
  assert.equal(f.exchanges(), 4);
});

test("browser login failures return to the guide with only a known reason", async (t) => {
  const f = await fixture(t);
  for (const [status, query, reason] of [
    [200, "error=access_denied&error_description=private", "CANCELLED"],
    [200, "state=second-state", "INVALID_STATE"],
    [403, "code=test-code", "ORG_ACCESS"],
    [404, "code=test-code", "FORBIDDEN"],
    [503, "code=test-code", "UNAVAILABLE"],
  ] as const) {
    f.membership(status, "missing");
    const { state, cookie } = await f.start();
    const response = await f.request(
      prefix + "/github/callback?state=" + state + "&" + query,
      { headers: { cookie, accept: "text/html,application/xhtml+xml" } },
    );
    assert.equal(response.status, 303);
    assert.equal(
      response.headers.get("location"),
      "/welcome?loginError=" + reason,
    );
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.ok(
      !response.headers
        .getSetCookie()
        .some((value) => value.startsWith("weforge_session=")),
    );
  }
  assert.equal(f.exchanges(), 3);
});

test("rate-limited membership checks never prompt for organization approval", async (t) => {
  const f = await fixture(t);
  for (const [status, headers] of [
    [403, { "X-RateLimit-Remaining": "0" }],
    [403, { "Retry-After": "60" }],
    [429, {}],
  ] as const) {
    f.membership(status, "active", headers);
    const { state, cookie } = await f.start();
    const result = await f.request(
      prefix + "/github/callback?state=" + state + "&code=test-code",
      { headers: { cookie, accept: "text/html" } },
    );
    assert.equal(result.status, 303);
    assert.equal(
      result.headers.get("location"),
      "/welcome?loginError=UNAVAILABLE",
    );
    assert.ok(
      !result.headers
        .getSetCookie()
        .some((header) => header.startsWith("weforge_session=")),
    );
  }
});

test("provider diagnostics contain only known categories and status codes", async () => {
  const config = {
    clientId,
    clientSecret,
    organization: githubOrg,
    origin: browserOrigin,
  };
  const run = (provider: typeof fetch) =>
    githubMember(config, "test-code", "test-verifier", provider);
  const sensitive = "private-provider-details";
  await assert.rejects(
    run(async () => {
      throw new Error(sensitive);
    }),
    { message: "GitHub login: exchange network" },
  );
  await assert.rejects(
    run(async () => {
      throw new DOMException(sensitive, "TimeoutError");
    }),
    { message: "GitHub login: exchange timeout" },
  );
  await assert.rejects(
    run(async () => new Response(sensitive)),
    { message: "GitHub login: exchange invalid_response" },
  );
  await assert.rejects(
    run(async () =>
      Response.json({
        error: "incorrect_client_credentials",
        error_description: sensitive,
      }),
    ),
    { message: "GitHub login: exchange credentials" },
  );
  await assert.rejects(
    run(async () =>
      Response.json({
        error: "redirect_uri_mismatch",
        error_description: sensitive,
      }),
    ),
    { message: "GitHub login: exchange callback" },
  );
  assert.equal(
    await run(async () => Response.json({ error: "bad_verification_code" })),
    null,
  );
  // A 403 on the profile endpoint is not an organization membership response.
  await assert.rejects(
    run(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/login/oauth/access_token")
        return Response.json({ access_token: accessToken });
      if (url.pathname === "/user")
        return new Response(sensitive, { status: 403 });
      return Response.json({ state: "active" });
    }),
    { message: "GitHub login: profile http 403", organizationDenied: false },
  );
});
