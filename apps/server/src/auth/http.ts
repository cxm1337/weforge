import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool } from "pg";
import { fail, sendJson } from "../http.ts";
import {
  authorizationUrl,
  githubMember,
  GitHubLoginError,
  type AuthConfig,
} from "./github.ts";
import {
  createLoginAttempt,
  consumeLoginAttempt,
  createSession,
  loginTtlSeconds,
  readCookie,
  revokeSession,
  sessionToken,
  sessionTtlSeconds,
  sessionIdentity,
} from "./store.ts";
export { readAuthConfig, type AuthConfig } from "./github.ts";

const prefix = "/api/v1/auth/";
const bindingName = "weforge_oauth";
const sessionName = "weforge_session";
const routes = new Map([
  [prefix + "github", "GET"],
  [prefix + "github/callback", "GET"],
  [prefix + "session", "GET"],
  [prefix + "logout", "POST"],
]);

function cookie(
  name: string,
  value: string,
  maxAge: number,
  config: AuthConfig,
) {
  const path = name === bindingName ? prefix + "github/callback" : "/";
  return `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.origin.startsWith("https:") ? "; Secure" : ""}`;
}

export function createAuthHandler(
  pool: Pool | undefined,
  config: AuthConfig | null,
  fetchImpl: typeof fetch = fetch,
  ensureReady?: (pool: Pool) => Promise<void>,
) {
  return async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    const [path, query = ""] = (request.url ?? "/").split("?", 2);
    const method = routes.get(path);
    if (!method) return fail(response, 404, "NOT_FOUND");
    if (request.method !== method) {
      response.setHeader("Allow", method);
      return fail(response, 405, "METHOD_NOT_ALLOWED");
    }
    function loginFailure(
      status: number,
      reason:
        | "CANCELLED"
        | "INVALID_STATE"
        | "FORBIDDEN"
        | "ORG_ACCESS"
        | "UNAVAILABLE",
    ) {
      const loginPage =
        path === prefix + "github" || path === prefix + "github/callback";
      if (loginPage && request.headers.accept?.includes("text/html")) {
        response.writeHead(303, { Location: "/welcome?loginError=" + reason });
        response.end();
        return;
      }
      fail(
        response,
        status,
        reason === "CANCELLED" || reason === "ORG_ACCESS"
          ? "FORBIDDEN"
          : reason,
      );
    }

    const previous = sessionToken(request.headers.cookie);
    try {
      if (!pool || !config) return loginFailure(503, "UNAVAILABLE");
      if (
        path === prefix + "logout" &&
        request.headers.origin !== config.origin
      )
        return fail(response, 403, "FORBIDDEN");
      await ensureReady?.(pool);
      if (path === prefix + "session") {
        const identity = await sessionIdentity(pool, previous);
        return sendJson(response, 200, {
          user: identity && { login: identity.login },
        });
      }
      if (path === prefix + "logout") {
        await revokeSession(pool, previous);
        response.setHeader("Set-Cookie", cookie(sessionName, "", 0, config));
        response.writeHead(204);
        response.end();
        return;
      }
      if (path === prefix + "github") {
        const { state, browserToken, verifier } =
          await createLoginAttempt(pool);
        response.setHeader(
          "Set-Cookie",
          cookie(bindingName, browserToken, loginTtlSeconds, config),
        );
        response.writeHead(302, {
          Location: authorizationUrl(config, state, verifier),
        });
        response.end();
        return;
      }
      const params = new URLSearchParams(query);
      const states = params.getAll("state");
      const binding = readCookie(request.headers.cookie, bindingName);
      if (!binding || states.length !== 1)
        return loginFailure(400, "INVALID_STATE");
      const verifier = await consumeLoginAttempt(pool, states[0], binding);
      if (!verifier) return loginFailure(400, "INVALID_STATE");
      const clearBinding = cookie(bindingName, "", 0, config);
      response.setHeader("Set-Cookie", clearBinding);
      if (params.has("error"))
        return loginFailure(
          403,
          params.get("error") === "access_denied" ? "CANCELLED" : "FORBIDDEN",
        );
      const codes = params.getAll("code");
      if (codes.length !== 1 || !codes[0] || codes[0].length > 1024)
        return loginFailure(400, "INVALID_STATE");
      const user = await githubMember(config, codes[0], verifier, fetchImpl);
      if (!user) return loginFailure(403, "FORBIDDEN");
      const token = await createSession(pool, user, previous);
      response.setHeader("Set-Cookie", [
        clearBinding,
        cookie(sessionName, token, sessionTtlSeconds, config),
      ]);
      response.writeHead(302, { Location: config.origin + "/" });
      response.end();
    } catch (error) {
      if (error instanceof GitHubLoginError && error.organizationDenied)
        return loginFailure(403, "ORG_ACCESS");
      if (path === prefix + "github/callback") {
        console.warn(
          error instanceof GitHubLoginError
            ? error.message
            : "GitHub login: callback unavailable",
        );
      }
      loginFailure(503, "UNAVAILABLE");
    }
  };
}
