import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { type MailClient, MailError } from "./mail/client.ts";
import { createMcpServer, MailUnavailableError, type ServerOptions } from "./server.ts";

const fakeMail = (over: Partial<MailClient> = {}): MailClient =>
  ({
    listFolders: async () => [
      { path: "INBOX", name: "INBOX", role: "inbox", messages: 1, unread: 0 },
    ],
    roleOf: async () => "inbox",
    listMessages: async () => ({ items: [] }),
    searchMessages: async (p) => ({ items: [], nextCursor: p.cursor }),
    readMessage: async () => {
      throw new MailError("stale_id", "This message id is out of date.");
    },
    getThread: async () => [],
    listAttachments: async () => [],
    saveDraft: async () => ({}),
    close: async () => undefined,
    ...over,
  }) as MailClient;

export async function connect(getMail: ServerOptions["getMail"]) {
  const server = createMcpServer({ getMail, transport: "stdio" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }) as Promise<{
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
      content: { type: string; text: string }[];
    }>;
  return { client, call };
}

describe("MCP tools", () => {
  it("exposes the six read tools, all read-only", async () => {
    const { client } = await connect(() => fakeMail());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "get_thread",
      "list_attachments",
      "list_folders",
      "list_messages",
      "read_message",
      "search_messages",
    ]);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "read_message")?.description).toMatch(/untrusted/);
  });

  it("returns structured results", async () => {
    const { call } = await connect(() => fakeMail());
    const r = await call("list_folders");
    expect(r.structuredContent).toEqual({
      folders: [{ path: "INBOX", name: "INBOX", role: "inbox", messages: 1, unread: 0 }],
    });
  });

  it("turns mail errors into tool errors the model can read", async () => {
    const { call } = await connect(() => fakeMail());
    const r = await call("read_message", { id: "1.2.SU5CT1g" });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/out of date/);
  });

  it("explains when Bridge is not ready", async () => {
    const { call } = await connect(() => {
      throw new MailUnavailableError("Proton Mail Bridge is still syncing your mailbox.");
    });
    const r = await call("list_folders");
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/still syncing/);
  });

  it("rejects bad input before it reaches IMAP", async () => {
    const { call } = await connect(() => fakeMail());
    const r = await call("list_messages", { limit: 500 });
    expect(r.isError).toBe(true);
  });
});

describe("save_draft", () => {
  it("is absent unless READONLY=false", async () => {
    const { client } = await connect(() => fakeMail());
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("save_draft");
  });
});
