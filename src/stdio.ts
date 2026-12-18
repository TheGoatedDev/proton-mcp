#!/usr/bin/env node
if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) await import("./telemetry/instrumentation.ts");

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { stdioCredentials, stdioEnv } from "./env.ts";
import { createMailClient } from "./mail/client.ts";
import { createMcpServer } from "./server.ts";

const env = stdioEnv();
const creds = stdioCredentials(env);
const mail = createMailClient(async () => creds);
const server = createMcpServer({ getMail: () => mail, transport: "stdio", readonly: env.READONLY });
await server.connect(new StdioServerTransport());
process.stdin.once("end", () => void mail.close());
