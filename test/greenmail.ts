import { ImapFlow } from "imapflow";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import type { ImapCredentials } from "../src/mail/client.ts";

export const USER = "owner@example.test";
export const PASS = "bridge-pass-123";

export interface Mailbox {
  container: StartedTestContainer;
  creds: ImapCredentials;
  stop: () => Promise<void>;
}

/** GreenMail stands in for Bridge's IMAP server: real protocol, no Proton account. */
export async function startGreenMail(): Promise<Mailbox> {
  const container = await new GenericContainer("greenmail/standalone:2.1.8")
    .withEnvironment({
      GREENMAIL_OPTS: `-Dgreenmail.setup.test.imap -Dgreenmail.setup.test.smtp -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=${USER}:${PASS} -Dgreenmail.users.login=email`,
    })
    .withExposedPorts(3143)
    .withWaitStrategy(Wait.forLogMessage(/Starting GreenMail standalone/))
    .start();
  const creds: ImapCredentials = {
    host: container.getHost(),
    port: container.getMappedPort(3143),
    username: USER,
    password: PASS,
  };
  // GreenMail logs nothing once IMAP is up, so poll a login until it works.
  for (let i = 0; ; i++) {
    const c = client(creds);
    try {
      await c.connect();
      await c.logout();
      break;
    } catch (err) {
      if (i > 50) throw err;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  return { container, creds, stop: async () => void (await container.stop()) };
}

const client = (creds: ImapCredentials) =>
  new ImapFlow({
    host: creds.host,
    port: creds.port,
    secure: false,
    auth: { user: creds.username, pass: creds.password },
    logger: false,
  });

export interface Seed {
  folder?: string;
  raw: string;
  seen?: boolean;
  date?: Date;
}

export async function seed(creds: ImapCredentials, messages: Seed[], folders: string[] = []) {
  const c = client(creds);
  await c.connect();
  for (const f of folders) await c.mailboxCreate(f).catch(() => undefined);
  for (const m of messages)
    await c.append(m.folder ?? "INBOX", m.raw, m.seen ? ["\\Seen"] : [], m.date);
  await c.logout();
}

export function rfc822(h: {
  from: string;
  to?: string;
  subject: string;
  date: string;
  messageId: string;
  inReplyTo?: string;
  references?: string;
  body?: string;
  html?: string;
  attachment?: { name: string; type: string; data: string };
}): string {
  const lines = [
    `From: ${h.from}`,
    `To: ${h.to ?? USER}`,
    `Subject: ${h.subject}`,
    `Date: ${h.date}`,
    `Message-ID: ${h.messageId}`,
    ...(h.inReplyTo ? [`In-Reply-To: ${h.inReplyTo}`] : []),
    ...(h.references ? [`References: ${h.references}`] : []),
    "MIME-Version: 1.0",
  ];
  if (h.attachment) {
    const b = "BOUNDARY42";
    lines.push(`Content-Type: multipart/mixed; boundary="${b}"`, "");
    lines.push(`--${b}`, "Content-Type: text/plain; charset=utf-8", "", h.body ?? "");
    lines.push(
      `--${b}`,
      `Content-Type: ${h.attachment.type}; name="${h.attachment.name}"`,
      `Content-Disposition: attachment; filename="${h.attachment.name}"`,
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(h.attachment.data).toString("base64"),
      `--${b}--`,
    );
  } else if (h.html) {
    lines.push("Content-Type: text/html; charset=utf-8", "", h.html);
  } else {
    lines.push("Content-Type: text/plain; charset=utf-8", "", h.body ?? "");
  }
  return `${lines.join("\r\n")}\r\n`;
}
