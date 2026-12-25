import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, chmod, lstat, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const SCOPES = ["whatsapp.read", "whatsapp.send", "events"];
const ADDITIONAL_SCOPES = new Set(["instagram.read", "instagram.send", "facebook.read", "facebook.send", "instagram.private.read", "instagram.private.send"]);
const MAX_CLIENTS = 100;
const MAX_CODES = 100;
const MAX_TOKENS = 300;
const MAX_SESSIONS = 10;
const MAX_CSRF = 100;
const REFRESH_LIFETIME_MS = 30 * 24 * 60 * 60_000;

export class OAuthError extends Error {
  constructor(code, description, status = 400) {
    super(description);
    this.name = "OAuthError";
    this.code = code;
    this.status = status;
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function secret(bytes = 32) {
  return randomBytes(bytes).toString("base64url");
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null) return [];
  return [value];
}

function parseScopes(value, supportedScopes = SCOPES) {
  const scopes = [...new Set(String(value || "").split(/\s+/).filter(Boolean))];
  if (scopes.some((scope) => !supportedScopes.includes(scope))) {
    throw new OAuthError("invalid_scope", "The requested scope is not supported");
  }
  return scopes;
}

function validateRedirectUri(raw, allowLocalRedirects) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new OAuthError("invalid_redirect_uri", "redirect_uri is invalid");
  }
  if (url.username || url.password || url.hash) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uri must not include credentials or a fragment");
  }
  const productionHost = url.protocol === "https:" &&
    (url.hostname === "chatgpt.com" || url.hostname === "chat.openai.com");
  const localHost = allowLocalRedirects &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1");
  if (!productionHost && !localHost) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uri domain is not on the allowlist");
  }
  return url.toString();
}

function cleanState(state, now) {
  for (const collection of ["codes", "accessTokens", "refreshTokens", "adminSessions", "oauthCsrf", "adminCsrf"]) {
    for (const [key, value] of Object.entries(state[collection])) {
      if (!value || value.expiresAt <= now) delete state[collection][key];
    }
  }
}

function trimObject(object, maximum, sortField = "createdAt") {
  const entries = Object.entries(object);
  if (entries.length <= maximum) return;
  entries.sort((a, b) => (a[1]?.[sortField] || 0) - (b[1]?.[sortField] || 0));
  for (const [key] of entries.slice(0, entries.length - maximum)) delete object[key];
}

function emptyState() {
  return {
    version: 1,
    clients: {},
    codes: {},
    accessTokens: {},
    refreshTokens: {},
    adminSessions: {},
    oauthCsrf: {},
    adminCsrf: {},
  };
}

function normalizeState(value) {
  const base = emptyState();
  if (!value || value.version !== 1) return base;
  for (const key of Object.keys(base)) {
    if (key === "version") continue;
    if (value[key] && typeof value[key] === "object" && !Array.isArray(value[key])) {
      base[key] = value[key];
    }
  }
  return base;
}

export async function readAdminToken(config = {}) {
  if (config.adminToken) return String(config.adminToken).trim();
  const tokenFile = config.adminTokenFile || process.env.ADMIN_TOKEN_FILE;
  if (tokenFile) {
    const stat = await lstat(tokenFile);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("ADMIN_TOKEN_FILE must be a regular file");
    if ((stat.mode & 0o077) !== 0) throw new Error("ADMIN_TOKEN_FILE permissions must be 0600 or stricter");
    return (await readFile(tokenFile, "utf8")).trim();
  }
  return String(process.env.ADMIN_TOKEN || "").trim();
}

export async function createAuthManager(config = {}) {
  const publicUrl = new URL(config.publicUrl || process.env.PUBLIC_URL || "");
  publicUrl.pathname = publicUrl.pathname.replace(/\/$/, "");
  publicUrl.search = "";
  publicUrl.hash = "";
  if (publicUrl.protocol !== "https:" && !(config.allowInsecureHttp && ["localhost", "127.0.0.1", "::1"].includes(publicUrl.hostname))) {
    throw new Error("PUBLIC_URL must use HTTPS");
  }
  const issuer = publicUrl.toString().replace(/\/$/, "");
  const resource = `${issuer}/mcp`;
  const dataDir = config.dataDir || process.env.DATA_DIR || join(process.cwd(), "data");
  const statePath = join(dataDir, "auth-state.json");
  const now = config.now || Date.now;
  const adminToken = await readAdminToken(config);
  const family = config.family;
  if (family && (!config.groupToken || config.groupToken.length < 32 || safeEqual(config.groupToken, adminToken))) {
    throw new Error("Separate family credentials are required");
  }
  const ownerId = family ? "family-owner-" + family.version : "owner";
  const groupId = family ? "family-group-" + family.version : null;
  if (adminToken.length < 16) throw new Error("ADMIN_TOKEN must contain at least 16 characters");
  const allowLocalRedirects = config.allowLocalRedirects === true || process.env.ALLOW_LOCAL_OAUTH_REDIRECTS === "true";
  if (config.additionalScopes !== undefined && (!Array.isArray(config.additionalScopes)
    || config.additionalScopes.some((scope) => typeof scope !== "string" || !ADDITIONAL_SCOPES.has(scope)))) {
    throw new Error("additionalScopes contains unsupported scopes");
  }
  const scopes = [...SCOPES, ...new Set(config.additionalScopes || [])];

  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await chmod(dataDir, 0o700);
  let state = emptyState();
  try {
    const stat = await lstat(statePath);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("OAuth state path is unsafe");
    state = normalizeState(JSON.parse(await readFile(statePath, "utf8")));
    await chmod(statePath, 0o600);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  let mutation = Promise.resolve();
  async function persist() {
    trimObject(state.codes, MAX_CODES);
    trimObject(state.accessTokens, MAX_TOKENS);
    trimObject(state.refreshTokens, MAX_TOKENS);
    trimObject(state.adminSessions, MAX_SESSIONS);
    trimObject(state.oauthCsrf, MAX_CSRF);
    trimObject(state.adminCsrf, MAX_CSRF);
    const temporary = `${statePath}.${process.pid}.${secret(8)}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, statePath);
    await chmod(statePath, 0o600);
  }

  // Grants of another configuration are removed at startup, so restoring that
  // configuration later cannot reactivate them.
  let retired = false;
  for (const collection of ["codes", "accessTokens", "refreshTokens"]) {
    for (const [key, grant] of Object.entries(state[collection])) {
      if ([ownerId, groupId].includes(grant?.principal ?? "owner")) continue;
      delete state[collection][key];
      retired = true;
    }
  }
  if (retired) await persist();

  async function mutate(operation) {
    const previous = mutation;
    let release;
    mutation = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      cleanState(state, now());
      let result;
      let operationError;
      try {
        result = await operation();
      } catch (error) {
        operationError = error;
      }
      await persist();
      if (operationError) throw operationError;
      return result;
    } finally {
      release();
    }
  }

  async function inspect(operation) {
    await mutation;
    return operation();
  }

  function requireClient(clientId, redirectUri) {
    const client = state.clients[clientId];
    if (!client) throw new OAuthError("invalid_client", "OAuth client does not exist", 401);
    const normalized = validateRedirectUri(redirectUri, allowLocalRedirects);
    if (!client.redirectUris.includes(normalized)) {
      throw new OAuthError("invalid_grant", "redirect_uri does not match the registered URI");
    }
    return { client, redirectUri: normalized };
  }

  function normalizeAuthorization(params) {
    const clientId = String(params.client_id || "");
    const { redirectUri } = requireClient(clientId, String(params.redirect_uri || ""));
    if (params.response_type !== "code") throw new OAuthError("unsupported_response_type", "Only the code response type is supported");
    if (params.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(String(params.code_challenge || ""))) {
      throw new OAuthError("invalid_request", "PKCE with S256 is required");
    }
    if (String(params.resource || "") !== resource) throw new OAuthError("invalid_target", "resource does not match");
    const requestedScopes = parseScopes(params.scope, scopes);
    if (requestedScopes.length === 0) throw new OAuthError("invalid_scope", "At least one scope is required");
    return {
      clientId,
      redirectUri,
      state: String(params.state || ""),
      codeChallenge: String(params.code_challenge),
      resource,
      scopes: requestedScopes,
    };
  }

  return {
    issuer,
    resource,
    scopes: [...scopes],

    protectedResourceMetadata() {
      return {
        resource,
        authorization_servers: [issuer],
        scopes_supported: [...scopes],
      };
    },

    authorizationServerMetadata() {
      return {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: [...scopes],
        authorization_response_iss_parameter_supported: true,
      };
    },

    challenge(scopes = []) {
      const scope = scopes.length ? `, scope="${scopes.join(" ")}"` : "";
      return `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp"${scope}`;
    },

    async registerClient(body) {
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new OAuthError("invalid_client_metadata", "client metadata is invalid");
      const redirectUris = [...new Set(asArray(body.redirect_uris).map((uri) => validateRedirectUri(String(uri), allowLocalRedirects)))];
      if (redirectUris.length === 0 || redirectUris.length > 10) throw new OAuthError("invalid_redirect_uris", "Provide between 1 and 10 redirect URIs");
      if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== "none") {
        throw new OAuthError("invalid_client_metadata", "Only public clients are supported");
      }
      const grants = asArray(body.grant_types || ["authorization_code", "refresh_token"]);
      if (grants.some((grant) => !["authorization_code", "refresh_token"].includes(grant))) {
        throw new OAuthError("invalid_client_metadata", "grant_types are not supported");
      }
      const responses = asArray(body.response_types || ["code"]);
      if (responses.length !== 1 || responses[0] !== "code") throw new OAuthError("invalid_client_metadata", "response_types are not supported");
      return mutate(async () => {
        if (Object.keys(state.clients).length >= MAX_CLIENTS) {
          const inUse = new Set([
            ...Object.values(state.codes), ...Object.values(state.accessTokens), ...Object.values(state.refreshTokens),
            ...Object.values(state.oauthCsrf).map((pending) => pending.request),
          ].map((grant) => grant.clientId));
          const stale = Object.values(state.clients).find((client) =>
            client.clientName === "Deployment acceptance" && client.redirectUris.length === 1 &&
            client.redirectUris[0] === "https://chatgpt.com/connector_platform/oauth/callback" &&
            client.createdAt <= now() - REFRESH_LIFETIME_MS && !inUse.has(client.clientId));
          if (!stale) throw new OAuthError("temporarily_unavailable", "OAuth client registration limit reached", 429);
          delete state.clients[stale.clientId];
        }
        const clientId = `client_${secret(24)}`;
        state.clients[clientId] = {
          clientId,
          redirectUris,
          clientName: String(body.client_name || "OpenAI client").slice(0, 100),
          createdAt: now(),
        };
        return {
          client_id: clientId,
          client_id_issued_at: Math.floor(now() / 1000),
          redirect_uris: redirectUris,
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        };
      });
    },

    async beginAuthorization(params) {
      await mutation;
      const request = normalizeAuthorization(params);
      return mutate(async () => {
        if (!state.clients[request.clientId]) throw new OAuthError("invalid_client", "OAuth client does not exist", 401);
        const csrf = secret();
        state.oauthCsrf[sha256(csrf)] = {
          request,
          createdAt: now(),
          expiresAt: now() + 10 * 60_000,
        };
        return { csrf, request };
      });
    },

    async authorizationErrorRedirect(params, error) {
      return inspect(() => {
        const clientId = String(params.clientId || params.client_id || "");
        const rawRedirect = String(params.redirectUri || params.redirect_uri || "");
        const { redirectUri } = requireClient(clientId, rawRedirect);
        const redirect = new URL(redirectUri);
        redirect.searchParams.set("error", error.code || "invalid_request");
        redirect.searchParams.set("error_description", error.message || "Authorization failed");
        const requestState = params.state;
        if (requestState) redirect.searchParams.set("state", String(requestState));
        redirect.searchParams.set("iss", issuer);
        return redirect.toString();
      });
    },

    async approveAuthorization(fields) {
      const csrfHash = sha256(String(fields.csrf || ""));
      return mutate(async () => {
        const pending = state.oauthCsrf[csrfHash];
        delete state.oauthCsrf[csrfHash];
        if (!pending || pending.expiresAt <= now()) throw new OAuthError("invalid_request", "Authorization page expired. Start again.");
        const groupLogin = family && safeEqual(String(fields.admin_token || ""), config.groupToken);
        if (!groupLogin && !safeEqual(String(fields.admin_token || ""), adminToken)) {
          const error = new OAuthError("access_denied", "Admin authentication failed", 403);
          error.authorizationRequest = pending.request;
          throw error;
        }
        const code = secret();
        state.codes[sha256(code)] = {
          ...pending.request,
          principal: groupLogin ? groupId : ownerId,
          createdAt: now(),
          expiresAt: now() + 5 * 60_000,
        };
        return { code, ...pending.request };
      });
    },

    async exchangeToken(fields) {
      const grantType = String(fields.grant_type || "");
      if (grantType === "authorization_code") {
        const codeHash = sha256(String(fields.code || ""));
        return mutate(async () => {
          const grant = state.codes[codeHash];
          if (!grant || grant.expiresAt <= now()) throw new OAuthError("invalid_grant", "authorization code is invalid or has already been used");
          const { redirectUri } = requireClient(String(fields.client_id || ""), String(fields.redirect_uri || ""));
          if (grant.clientId !== fields.client_id || grant.redirectUri !== redirectUri || String(fields.resource || "") !== grant.resource) {
            throw new OAuthError("invalid_grant", "authorization code does not match the request");
          }
          const verifier = String(fields.code_verifier || "");
          if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new OAuthError("invalid_grant", "PKCE verifier is invalid");
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          if (!safeEqual(challenge, grant.codeChallenge)) throw new OAuthError("invalid_grant", "PKCE verifier is invalid");
          delete state.codes[codeHash];
          return issueTokens(grant.clientId, grant.scopes, grant.resource, grant.principal);
        });
      }
      if (grantType === "refresh_token") {
        const refreshHash = sha256(String(fields.refresh_token || ""));
        return mutate(async () => {
          const grant = state.refreshTokens[refreshHash];
          if (!grant || grant.expiresAt <= now()) throw new OAuthError("invalid_grant", "refresh token is invalid");
          if (grant.clientId !== fields.client_id || String(fields.resource || "") !== grant.resource) {
            throw new OAuthError("invalid_grant", "refresh token does not match the request");
          }
          if (!state.clients[String(fields.client_id || "")]) throw new OAuthError("invalid_client", "OAuth client does not exist", 401);
          const requested = fields.scope ? parseScopes(fields.scope, scopes) : grant.scopes;
          if (requested.some((scope) => !grant.scopes.includes(scope))) throw new OAuthError("invalid_scope", "Cannot expand refresh token scopes");
          delete state.refreshTokens[refreshHash];
          return issueTokens(grant.clientId, requested, grant.resource, grant.principal);
        });
      }
      throw new OAuthError("unsupported_grant_type", "grant_type is not supported");
    },

    async authenticateBearer(header, requiredScopes = []) {
      const match = /^Bearer ([A-Za-z0-9_-]{20,})$/.exec(String(header || ""));
      if (!match) throw new OAuthError("invalid_token", "A valid access token is required", 401);
      return inspect(() => {
        const token = state.accessTokens[sha256(match[1])];
        if (!token || token.expiresAt <= now() || token.resource !== resource) {
          throw new OAuthError("invalid_token", "access token is invalid or has expired", 401);
        }
        if (requiredScopes.some((scope) => !token.scopes.includes(scope))) {
          const error = new OAuthError("insufficient_scope", "access token has insufficient scope", 403);
          error.requiredScopes = [...requiredScopes];
          throw error;
        }
        const id = token.principal ?? "owner";
        if (id !== ownerId && id !== groupId) throw new OAuthError("invalid_token", "Reconnect WhatsApp", 401);
        return { id, scopes: [...token.scopes], clientId: token.clientId };
      });
    },

    async createAdminSession(presentedToken) {
      if (!safeEqual(String(presentedToken || ""), adminToken)) throw new OAuthError("access_denied", "Admin authentication failed", 403);
      return mutate(async () => {
        const session = secret();
        state.adminSessions[sha256(session)] = { createdAt: now(), expiresAt: now() + 12 * 60 * 60_000 };
        return session;
      });
    },

    async authenticateAdmin(session) {
      const sessionHash = sha256(String(session || ""));
      return inspect(() => {
        const record = state.adminSessions[sessionHash];
        if (!record || record.expiresAt <= now()) throw new OAuthError("access_denied", "Admin session expired", 401);
        return sessionHash;
      });
    },

    async createAdminCsrf(session) {
      const sessionHash = await this.authenticateAdmin(session);
      return mutate(async () => {
        const csrf = secret();
        state.adminCsrf[sha256(csrf)] = { sessionHash, createdAt: now(), expiresAt: now() + 30 * 60_000 };
        return csrf;
      });
    },

    async consumeAdminCsrf(session, csrf) {
      const sessionHash = await this.authenticateAdmin(session);
      return mutate(async () => {
        const csrfHash = sha256(String(csrf || ""));
        const record = state.adminCsrf[csrfHash];
        delete state.adminCsrf[csrfHash];
        if (!record || record.expiresAt <= now() || !safeEqual(record.sessionHash, sessionHash)) {
          throw new OAuthError("invalid_request", "CSRF token is invalid or has already been used", 403);
        }
        return true;
      });
    },

    async destroyAdminSession(session, csrf) {
      const sessionHash = await this.authenticateAdmin(session);
      await this.consumeAdminCsrf(session, csrf);
      return mutate(async () => { delete state.adminSessions[sessionHash]; });
    },
  };

  function issueTokens(clientId, scopes, tokenResource, principal = "owner") {
    if (principal !== ownerId && principal !== groupId) throw new OAuthError("invalid_grant", "Reconnect WhatsApp");
    const accessToken = secret();
    const refreshToken = secret();
    const createdAt = now();
    state.accessTokens[sha256(accessToken)] = {
      clientId,
      scopes,
      resource: tokenResource,
      principal,
      createdAt,
      expiresAt: createdAt + 15 * 60_000,
    };
    state.refreshTokens[sha256(refreshToken)] = {
      clientId,
      scopes,
      resource: tokenResource,
      principal,
      createdAt,
      expiresAt: createdAt + REFRESH_LIFETIME_MS,
    };
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 15 * 60,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }
}
