import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";
import type { ImapCredentials } from "./mail/client.ts";

const bool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

/** stdio mode: talks to a Proton Mail Bridge app already running on this machine. */
export function stdioEnv(runtimeEnv: NodeJS.ProcessEnv = process.env) {
  return createEnv({
    server: {
      IMAP_HOST: z.string().default("127.0.0.1"),
      IMAP_PORT: z.coerce.number().int().default(1143),
      IMAP_USERNAME: z.string().min(1),
      IMAP_PASSWORD: z.string().min(1),
      /** Bridge's exported cert.pem. Without it the system trust store is used. */
      IMAP_CA_FILE: z.string().optional(),
      READONLY: bool.default(true),
    },
    runtimeEnv,
    emptyStringAsUndefined: true,
  });
}

export function stdioCredentials(env: ReturnType<typeof stdioEnv>): ImapCredentials {
  return {
    host: env.IMAP_HOST,
    port: env.IMAP_PORT,
    username: env.IMAP_USERNAME,
    password: env.IMAP_PASSWORD,
    ca: env.IMAP_CA_FILE ? readFileSync(env.IMAP_CA_FILE, "utf8") : undefined,
  };
}

/** HTTP mode: the hosted server, running Bridge as its child. */
export function httpEnv(runtimeEnv: NodeJS.ProcessEnv = process.env) {
  const configHome = runtimeEnv.XDG_CONFIG_HOME || join(runtimeEnv.HOME || homedir(), ".config");
  return createEnv({
    server: {
      PUBLIC_URL: z.url(),
      ADMIN_PASSWORD_HASH: z.string().startsWith("scrypt$", "Generate with `pnpm hash-password`"),
      DATABASE_PATH: z.string().default("./data/proton-mcp.db"),
      PORT: z.coerce.number().int().default(3000),
      READONLY: bool.default(true),
      BRIDGE_BIN: z.string().default("bridge"),
      /** Where Bridge writes grpcServerConfig.json: os.UserConfigDir()/protonmail/bridge-v3. */
      BRIDGE_CONFIG_DIR: z.string().default(join(configHome, "protonmail", "bridge-v3")),
      BRIDGE_PROTO_PATH: z.string().optional(),
      BRIDGE_LOG_LEVEL: z
        .enum(["panic", "fatal", "error", "warn", "info", "debug"])
        .default("warn"),
    },
    runtimeEnv,
    emptyStringAsUndefined: true,
  });
}
