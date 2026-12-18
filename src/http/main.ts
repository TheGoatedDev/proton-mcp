if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) await import("../telemetry/instrumentation.ts");

import { serve } from "@hono/node-server";
import pino from "pino";
import type { BridgeController } from "../bridge/controller.ts";
import { BridgeSupervisor } from "../bridge/supervisor.ts";
import { openDb } from "../db/client.ts";
import { httpEnv } from "../env.ts";
import { createMailClient } from "../mail/client.ts";
import { createApp } from "./app.tsx";

const log = pino({ name: "proton-mcp" });
const env = httpEnv();

const bridge = new BridgeSupervisor({
  command: env.BRIDGE_BIN,
  args: ["--log-level", env.BRIDGE_LOG_LEVEL],
  configDir: env.BRIDGE_CONFIG_DIR,
  protoPath: env.BRIDGE_PROTO_PATH,
  log: (line) => log.info({ bridge: true }, line),
});
bridge.on("ready", (c: BridgeController) => {
  const status = c.getStatus();
  log.info(
    { loggedIn: c.hasUser(), keychain: status.keychain, restarts: bridge.restartCount },
    "bridge connected",
  );
  if (status.keychainMissing) {
    log.fatal(
      "Bridge has no usable keychain (pass/gpg). Refusing to run with an unencrypted vault.",
    );
    void shutdown(1);
  }
  // Without a keychain Bridge falls back to a vault with a fixed key. Refuse to run like that.
  c.once("keychainMissing", () => {
    log.fatal(
      "Bridge has no usable keychain (pass/gpg). Refusing to run with an unencrypted vault.",
    );
    void shutdown(1);
  });
});
bridge.on("exit", (e) => log.warn(e, "bridge exited"));
bridge.on("error", (err: Error) => log.error({ err: err.message }, "bridge start failed"));
bridge.start();

const mail = createMailClient(async () => (await bridge.ready()).imapCredentials());
const { app } = createApp({
  db: openDb(env.DATABASE_PATH),
  adminPasswordHash: env.ADMIN_PASSWORD_HASH,
  publicUrl: env.PUBLIC_URL,
  bridge,
  mail,
  readonly: env.READONLY,
});

const server = serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  log.info({ port: info.port, publicUrl: env.PUBLIC_URL, readonly: env.READONLY }, "listening");
});

async function shutdown(code = 0) {
  server.close();
  await mail.close();
  await bridge.stop();
  process.exit(code);
}
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    log.info({ signal: sig }, "shutting down");
    void shutdown(0);
  });
}
