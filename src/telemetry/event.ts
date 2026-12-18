import { AsyncLocalStorage } from "node:async_hooks";
import { type Span, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { EventFields } from "./fields.ts";

const tracer = trace.getTracer("proton-mcp");
const root = new AsyncLocalStorage<Span>();

/** Adds fields to the current unit of work's root span (the wide event), from any depth. */
export const event = {
  set(fields: Partial<EventFields>) {
    const span = root.getStore();
    if (!span) return;
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) span.setAttribute(k, v);
  },
};

/** Marks `span` as the wide event for everything that runs inside `fn`. */
export function asRootEvent<T>(span: Span | undefined, fn: () => T): T {
  return span ? root.run(span, fn) : fn();
}

/** A unit of work outside an HTTP request (stdio tool call, Bridge login step): its own root span. */
export async function withRootEvent<T>(
  name: string,
  fields: Partial<EventFields>,
  fn: () => Promise<T>,
): Promise<T> {
  if (root.getStore()) {
    event.set(fields);
    return fn();
  }
  return tracer.startActiveSpan(name, { kind: SpanKind.SERVER }, (span) =>
    root.run(span, async () => {
      event.set(fields);
      try {
        return await fn();
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.setAttribute("error.type", (err as Error).name ?? "Error");
        throw err;
      } finally {
        span.end();
      }
    }),
  );
}

export interface ToolEventMeta {
  tool: string;
  transport: "stdio" | "http";
  clientName?: string;
}

/**
 * One MCP tool call. Over HTTP the request span is already the wide event, so fields go there;
 * over stdio the tool call is the unit of work and gets its own root span.
 */
export function withToolEvent<T>(meta: ToolEventMeta, fn: () => Promise<T>): Promise<T> {
  return withRootEvent(
    `mcp.tool ${meta.tool}`,
    {
      "app.mcp.tool": meta.tool,
      "app.mcp.transport": meta.transport,
      "app.mcp.client_name": meta.clientName,
    },
    async () => {
      const result = await fn();
      if ((result as { isError?: boolean }).isError) event.set({ "app.mcp.tool_error": true });
      return result;
    },
  );
}
