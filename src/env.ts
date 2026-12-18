import { readFileSync } from "node:fs";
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
