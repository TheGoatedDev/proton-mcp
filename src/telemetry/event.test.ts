import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MESSAGES, SECRET_BODY, SECRET_SUBJECT, SENDER } from "../../test/fixtures.ts";
import { type Mailbox, PASS, seed, startGreenMail, USER } from "../../test/greenmail.ts";
import { createMailClient, type MailClient } from "../mail/client.ts";
import { connect } from "../server.test.ts";

const exporter = new InMemorySpanExporter();
const roots = () => exporter.getFinishedSpans().filter((s) => !s.parentSpanContext);

describe("wide events (stdio)", () => {
  let box: Mailbox;
  let mail: MailClient;

  beforeAll(async () => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    trace.setGlobalTracerProvider(
      new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }),
    );
    box = await startGreenMail();
    await seed(box.creds, MESSAGES, ["Archive2026"]);
    mail = createMailClient(async () => box.creds);
  }, 120_000);
  afterAll(async () => {
    await mail?.close();
    await box?.stop();
  });
  beforeEach(() => exporter.reset());

  it("one root span per tool call, with registry fields", async () => {
    const { call } = await connect(() => mail);
    await call("search_messages", { from: SENDER, limit: 1 });
    const [span] = roots();
    expect(roots()).toHaveLength(1);
    expect(span?.name).toBe("mcp.tool search_messages");
    expect(span?.attributes).toMatchObject({
      "app.mcp.tool": "search_messages",
      "app.mcp.transport": "stdio",
      "app.mcp.client_name": "test",
      "app.mail.folder_role": "all",
      "app.mail.result_count": 1,
    });
  });

  it("marks tool errors", async () => {
    const { call } = await connect(() => mail);
    await call("read_message", { id: "1.1.SU5CT1g" });
    expect(roots()[0]?.attributes).toMatchObject({
      "app.mcp.tool_error": true,
      "app.mail.error_code": "stale_id",
    });
  });

  it("never records addresses, subjects, bodies, folder names or credentials", async () => {
    const { call } = await connect(() => mail);
    const found = await call("search_messages", { from: SENDER, subject: "Quarterly" });
    const items = (found.structuredContent?.items ?? []) as { id: string }[];
    for (const m of items) {
      await call("read_message", { id: m.id });
      await call("get_thread", { id: m.id });
    }
    await call("list_messages", { folder: "Archive2026" });
    await call("list_folders");
    const dump = JSON.stringify(
      exporter.getFinishedSpans().map((s) => [s.name, s.attributes, s.events]),
    );
    for (const secret of [
      SENDER,
      SECRET_SUBJECT,
      "Quarterly",
      SECRET_BODY,
      "Archive2026",
      USER,
      PASS,
      "alice",
    ]) {
      expect(dump).not.toContain(secret);
    }
  });
});
