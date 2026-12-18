// Loaded only when OTEL_EXPORTER_OTLP_ENDPOINT is set. Plain OTLP, configured by OTEL_* env vars.
import { createRequire } from "node:module";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { NodeSDK } from "@opentelemetry/sdk-node";

const pkg = createRequire(import.meta.url)("../../package.json") as { version: string };
process.env.OTEL_SERVICE_NAME ??= "proton-mcp";
process.env.OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT ??= "512";
process.env.OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT ??= "2048";
process.env.OTEL_RESOURCE_ATTRIBUTES = [
  `service.version=${process.env.SERVICE_VERSION ?? pkg.version}`,
  process.env.OTEL_RESOURCE_ATTRIBUTES,
]
  .filter(Boolean)
  .join(",");

const sdk = new NodeSDK({
  traceExporter: new OTLPTraceExporter(),
});
sdk.start();

const shutdown = () => {
  void sdk.shutdown();
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
// stdio: the client closing stdin ends the process with no signal; flush buffered spans first.
process.once("beforeExit", shutdown);
