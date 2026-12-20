import { createHash } from "node:crypto";

export interface AuthConfig {
  clientId: string;
  clientSecret: string;
  organization: string;
  origin: string;
}

export function readAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
): AuthConfig | null {
  const {
    GITHUB_CLIENT_ID: clientId,
    GITHUB_CLIENT_SECRET: clientSecret,
    GITHUB_ORGANIZATION: organization,
    APP_ORIGIN: origin,
  } = env;
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret || !organization || !origin)
    throw new Error(
      "GitHub login requires GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_ORGANIZATION and APP_ORIGIN",
    );
  if (!/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(organization))
    throw new Error("GITHUB_ORGANIZATION must be an organization login");
  const url = new URL(origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("APP_ORIGIN must be an HTTPS origin or local HTTP origin");
  return { clientId, clientSecret, organization, origin: url.origin };
}

const callbackPath = "/api/v1/auth/github/callback";

export function authorizationUrl(
  config: AuthConfig,
  state: string,
  verifier: string,
) {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.origin + callbackPath,
    scope: "read:org",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  return url.href;
}

type Step = "exchange" | "membership" | "profile";

export class GitHubLoginError extends Error {
  readonly organizationDenied: boolean;

  constructor(
    step: Step,
    reason:
      | "timeout"
      | "network"
      | "invalid_response"
      | "credentials"
      | "callback"
      | "rate_limit"
      | "http",
    status?: number,
  ) {
    // The caller logs this message. Never include provider text, URLs or credentials.
    super(
      `GitHub login: ${step} ${reason}${status === undefined ? "" : " " + status}`,
    );
    this.organizationDenied =
      step === "membership" && reason === "http" && status === 403;
  }
}

async function githubRequest(
  step: Step,
  fetchImpl: typeof fetch,
  url: string,
  options: RequestInit,
) {
  try {
    const response = await fetchImpl(url, options);
    if (!response.ok) {
      await response.body?.cancel();
      if (step === "membership" && response.status === 404) return null;
      // GitHub also returns 403 for rate limits. Asking the org owner to
      // grant access cannot resolve those responses.
      if (
        response.status === 429 ||
        (response.status === 403 &&
          (response.headers.get("x-ratelimit-remaining") === "0" ||
            response.headers.has("retry-after")))
      )
        throw new GitHubLoginError(step, "rate_limit", response.status);
      throw new GitHubLoginError(step, "http", response.status);
    }
    const data: unknown = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new GitHubLoginError(step, "invalid_response");
    return data as Record<string, unknown>;
  } catch (error) {
    if (error instanceof GitHubLoginError) throw error;
    if (
      options.signal?.aborted ||
      (error instanceof Error && error.name === "TimeoutError")
    )
      throw new GitHubLoginError(step, "timeout");
    throw new GitHubLoginError(
      step,
      error instanceof SyntaxError ? "invalid_response" : "network",
    );
  }
}

export async function githubMember(
  config: AuthConfig,
  code: string,
  verifier: string,
  fetchImpl: typeof fetch,
) {
  const options = {
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  } as const;
  const token = await githubRequest(
    "exchange",
    fetchImpl,
    "https://github.com/login/oauth/access_token",
    {
      ...options,
      method: "POST",
      headers: { Accept: "application/json" },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.origin + callbackPath,
        code,
        code_verifier: verifier,
      }),
    },
  );
  if (token?.error === "bad_verification_code") return null;
  if (token?.error === "incorrect_client_credentials")
    throw new GitHubLoginError("exchange", "credentials");
  if (token?.error === "redirect_uri_mismatch")
    throw new GitHubLoginError("exchange", "callback");
  if (typeof token?.access_token !== "string" || !token.access_token)
    throw new GitHubLoginError("exchange", "invalid_response");
  const apiOptions = {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + token.access_token,
      "User-Agent": "WeForge",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  };
  const membership = await githubRequest(
    "membership",
    fetchImpl,
    "https://api.github.com/user/memberships/orgs/" +
      encodeURIComponent(config.organization),
    apiOptions,
  );
  if (membership?.state !== "active") return null;
  const user = await githubRequest(
    "profile",
    fetchImpl,
    "https://api.github.com/user",
    apiOptions,
  );
  if (
    typeof user?.id !== "number" ||
    !Number.isSafeInteger(user.id) ||
    user.id <= 0 ||
    typeof user.login !== "string" ||
    !user.login ||
    user.login.length > 255
  )
    throw new GitHubLoginError("profile", "invalid_response");
  return { id: user.id, login: user.login };
}
