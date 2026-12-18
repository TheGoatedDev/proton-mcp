import {
  InvalidGrantError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { and, eq, lt } from "drizzle-orm";
import type { Context } from "hono";
import { randomToken, sha256 } from "../crypto.ts";
import type { Db } from "../db/client.ts";
import { authCodes, oauthClients, tokens } from "../db/schema.ts";

export const ACCESS_TTL_S = 60 * 60;
export const REFRESH_TTL_S = 30 * 24 * 60 * 60;
const CODE_TTL_S = 5 * 60;
const PENDING_TTL_MS = 10 * 60_000;

export interface PendingAuthorization {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  expiresAt: number;
}

export interface ProviderOptions {
  now?: () => number;
  /** Renders the login page for a pending authorization. */
  renderLogin: (
    c: Context,
    requestId: string,
    pending: PendingAuthorization,
  ) => Response | Promise<Response>;
}

export class SqliteOAuthProvider implements OAuthServerProvider {
  /** In-memory: a restart just means the user reloads the login page from their client. */
  readonly pending = new Map<string, PendingAuthorization>();
  private readonly now: () => number;

  constructor(
    private readonly db: Db,
    private readonly opts: ProviderOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  private nowS() {
    return Math.floor(this.now() / 1000);
  }

  get clientsStore() {
    const db = this.db;
    const now = () => this.nowS();
    return {
      async getClient(clientId: string) {
        const row = db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)).get();
        return row?.info as OAuthClientInformationFull | undefined;
      },
      async registerClient(
        client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
      ) {
        // @hono/mcp generates client_id before calling us; keep it if present.
        const full = {
          ...client,
          client_id: (client as Partial<OAuthClientInformationFull>).client_id ?? randomToken(16),
          client_id_issued_at: now(),
        } as OAuthClientInformationFull;
        db.insert(oauthClients)
          .values({ clientId: full.client_id, info: full, createdAt: now() })
          .run();
        return full;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: unknown) {
    const c = res as Context; // @hono/mcp passes the Hono context in place of Express's res
    for (const [id, p] of this.pending) if (p.expiresAt < this.now()) this.pending.delete(id);
    const requestId = randomToken(24);
    const pending = { client, params, expiresAt: this.now() + PENDING_TTL_MS };
    this.pending.set(requestId, pending);
    c.res = await this.opts.renderLogin(c, requestId, pending);
  }

  takePending(requestId: string): PendingAuthorization | undefined {
    const p = this.pending.get(requestId);
    if (!p || p.expiresAt < this.now()) {
      this.pending.delete(requestId);
      return undefined;
    }
    return p;
  }

  /** Called after a successful login: consumes the pending request and returns the redirect URL with the code. */
  completeAuthorization(requestId: string): string {
    const p = this.takePending(requestId);
    if (!p) throw new Error("authorization request expired");
    this.pending.delete(requestId);
    const code = randomToken();
    this.db
      .insert(authCodes)
      .values({
        codeHash: sha256(code),
        clientId: p.client.client_id,
        codeChallenge: p.params.codeChallenge,
        redirectUri: p.params.redirectUri,
        scopes: (p.params.scopes ?? []).join(" "),
        resource: p.params.resource?.href ?? null,
        expiresAt: this.nowS() + CODE_TTL_S,
      })
      .run();
    const url = new URL(p.params.redirectUri);
    url.searchParams.set("code", code);
    if (p.params.state !== undefined) url.searchParams.set("state", p.params.state);
    return url.href;
  }

  private getCode(client: OAuthClientInformationFull, code: string) {
    const row = this.db
      .select()
      .from(authCodes)
      .where(eq(authCodes.codeHash, sha256(code)))
      .get();
    if (!row || row.clientId !== client.client_id || row.expiresAt < this.nowS()) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    return row;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string) {
    return this.getCode(client, code).codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const row = this.getCode(client, code);
    this.db.delete(authCodes).where(eq(authCodes.codeHash, row.codeHash)).run();
    if (redirectUri && redirectUri !== row.redirectUri)
      throw new InvalidGrantError("redirect_uri mismatch");
    return this.issue(client.client_id, row.scopes, row.resource);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
  ): Promise<OAuthTokens> {
    const hash = sha256(refreshToken);
    const row = this.db.select().from(tokens).where(eq(tokens.tokenHash, hash)).get();
    if (
      !row ||
      row.kind !== "refresh" ||
      row.clientId !== client.client_id ||
      row.expiresAt < this.nowS()
    ) {
      throw new InvalidGrantError("Invalid or expired refresh token");
    }
    this.db.delete(tokens).where(eq(tokens.tokenHash, hash)).run(); // rotate
    return this.issue(client.client_id, row.scopes, row.resource);
  }

  private issue(clientId: string, scopes: string, resource: string | null): OAuthTokens {
    const access = randomToken();
    const refresh = randomToken();
    const now = this.nowS();
    this.db.delete(tokens).where(lt(tokens.expiresAt, now)).run();
    this.db
      .insert(tokens)
      .values([
        {
          tokenHash: sha256(access),
          kind: "access",
          clientId,
          scopes,
          resource,
          expiresAt: now + ACCESS_TTL_S,
        },
        {
          tokenHash: sha256(refresh),
          kind: "refresh",
          clientId,
          scopes,
          resource,
          expiresAt: now + REFRESH_TTL_S,
        },
      ])
      .run();
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh,
      ...(scopes ? { scope: scopes } : {}),
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const row = this.db
      .select()
      .from(tokens)
      .where(and(eq(tokens.tokenHash, sha256(token)), eq(tokens.kind, "access")))
      .get();
    if (!row || row.expiresAt < this.nowS())
      throw new InvalidTokenError("Invalid or expired access token");
    return {
      token,
      clientId: row.clientId,
      scopes: row.scopes ? row.scopes.split(" ") : [],
      expiresAt: row.expiresAt,
      ...(row.resource ? { resource: new URL(row.resource) } : {}),
    };
  }

  async revokeToken(client: OAuthClientInformationFull, req: OAuthTokenRevocationRequest) {
    this.db
      .delete(tokens)
      .where(and(eq(tokens.tokenHash, sha256(req.token)), eq(tokens.clientId, client.client_id)))
      .run();
  }

  /** Proton logout: every client loses access. */
  revokeAll() {
    this.db.delete(tokens).run();
    this.db.delete(authCodes).run();
  }
}
