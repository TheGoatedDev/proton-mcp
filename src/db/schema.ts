import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const oauthClients = sqliteTable("oauth_clients", {
  clientId: text("client_id").primaryKey(),
  /** Full RFC 7591 client information as JSON. */
  info: text("info", { mode: "json" }).notNull(),
  createdAt: integer("created_at").notNull(),
});

/** Codes and tokens are stored only as SHA-256 hashes. */
export const authCodes = sqliteTable("auth_codes", {
  codeHash: text("code_hash").primaryKey(),
  clientId: text("client_id").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  scopes: text("scopes").notNull(),
  resource: text("resource"),
  expiresAt: integer("expires_at").notNull(),
});

export const tokens = sqliteTable("tokens", {
  tokenHash: text("token_hash").primaryKey(),
  kind: text("kind", { enum: ["access", "refresh"] }).notNull(),
  clientId: text("client_id").notNull(),
  scopes: text("scopes").notNull(),
  resource: text("resource"),
  expiresAt: integer("expires_at").notNull(),
});
