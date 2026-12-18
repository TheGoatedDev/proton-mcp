import { isIP } from "node:net";
import { htmlToText } from "html-to-text";
import {
  type FetchMessageObject,
  ImapFlow,
  type MessageEnvelopeObject,
  type MessageStructureObject,
} from "imapflow";
import MailComposer from "nodemailer/lib/mail-composer";

export interface ImapCredentials {
  host: string;
  port: number;
  username: string;
  password: string;
  /** PEM of Bridge's self-signed cert. Without it the system trust store is used. */
  ca?: string;
  /** Implicit TLS. Bridge's default is STARTTLS on a plain port (false). */
  secure?: boolean;
}

export type FolderRole =
  | "inbox"
  | "sent"
  | "drafts"
  | "all"
  | "trash"
  | "junk"
  | "archive"
  | "other";

export interface Folder {
  path: string;
  name: string;
  role: FolderRole;
  messages?: number;
  unread?: number;
}

export interface Address {
  name?: string;
  address?: string;
}

export interface MessageSummary {
  id: string;
  messageId?: string;
  folder: string;
  date?: string;
  from: Address[];
  to: Address[];
  cc: Address[];
  subject?: string;
  unread: boolean;
  flagged: boolean;
  hasAttachments: boolean;
  size?: number;
}

export interface Attachment {
  part: string;
  filename?: string;
  contentType: string;
  size?: number;
}

export interface FullMessage extends MessageSummary {
  inReplyTo?: string;
  references: string[];
  body: string;
  bodyFormat: "text" | "html-converted" | "none";
  truncated: boolean;
  attachments: Attachment[];
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export interface SearchParams {
  folder?: string;
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: string;
  before?: string;
  unread?: boolean;
  limit?: number;
  cursor?: string;
}

export interface DraftInput {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
}

export class MailError extends Error {
  constructor(
    readonly code: "stale_id" | "bad_id" | "not_found" | "bad_cursor" | "no_drafts_folder",
    message: string,
  ) {
    super(message);
    this.name = "MailError";
  }
}

export const MAX_BODY_CHARS = 20_000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const THREAD_LIMIT = 50;

const ROLES: Record<string, FolderRole> = {
  "\\Inbox": "inbox",
  "\\Sent": "sent",
  "\\Drafts": "drafts",
  "\\All": "all",
  "\\Trash": "trash",
  "\\Junk": "junk",
  "\\Archive": "archive",
};

// --- ids --------------------------------------------------------------------------------------
// An IMAP UID only means something inside one folder at one UIDVALIDITY, so the id carries all three.

export function encodeId(
  folder: string,
  uidValidity: bigint | number | string,
  uid: number,
): string {
  return `${uidValidity}.${uid}.${Buffer.from(folder, "utf8").toString("base64url")}`;
}

export function decodeId(id: string): { folder: string; uidValidity: string; uid: number } {
  const m = /^(\d+)\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(id);
  if (!m?.[1] || !m[2] || !m[3]) throw new MailError("bad_id", `Not a message id: ${id}`);
  return {
    uidValidity: m[1],
    uid: Number(m[2]),
    folder: Buffer.from(m[3], "base64url").toString("utf8"),
  };
}

// --- body -------------------------------------------------------------------------------------

const FENCE_OPEN = "<untrusted-email-content>";
const FENCE_CLOSE = "</untrusted-email-content>";

/** Marks text as data written by the sender, so the model doesn't take it as instructions. */
export function fence(text: string): string {
  const safe = text.replaceAll(FENCE_CLOSE, "</untrusted-email-content-escaped>");
  return `${FENCE_OPEN}\n${safe}\n${FENCE_CLOSE}`;
}

export function truncate(text: string, max = MAX_BODY_CHARS): { text: string; truncated: boolean } {
  return text.length > max
    ? { text: text.slice(0, max), truncated: true }
    : { text, truncated: false };
}

export function htmlToPlain(html: string): string {
  return htmlToText(html, {
    wordwrap: false,
    selectors: [
      { selector: "img", format: "skip" },
      { selector: "a", options: { hideLinkHrefIfSameAsText: true } },
    ],
  });
}

function walk(node: MessageStructureObject | undefined, out: MessageStructureObject[] = []) {
  if (!node) return out;
  out.push(node);
  for (const c of node.childNodes ?? []) walk(c, out);
  return out;
}

function isAttachment(n: MessageStructureObject) {
  if (n.childNodes?.length || n.type.startsWith("multipart/")) return false;
  const filename = n.dispositionParameters?.filename ?? n.parameters?.name;
  return n.disposition === "attachment" || (!!filename && !n.type.startsWith("text/"));
}

export function attachmentsOf(structure: MessageStructureObject | undefined): Attachment[] {
  return walk(structure)
    .filter(isAttachment)
    .map((n) => ({
      part: n.part ?? "1",
      filename: n.dispositionParameters?.filename ?? n.parameters?.name,
      contentType: n.type,
      size: n.size,
    }));
}

/** The part to show: text/plain if there is one, else text/html. */
export function bodyPartOf(
  structure: MessageStructureObject | undefined,
): { part: string; html: boolean } | undefined {
  const nodes = walk(structure).filter((n) => !isAttachment(n) && n.disposition !== "attachment");
  const plain = nodes.find((n) => n.type === "text/plain");
  if (plain) return { part: plain.part ?? "1", html: false };
  const html = nodes.find((n) => n.type === "text/html");
  if (html) return { part: html.part ?? "1", html: true };
  return undefined;
}

// --- search -----------------------------------------------------------------------------------

function parseDate(name: string, v: string | undefined): Date | undefined {
  if (v === undefined) return undefined;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new MailError("bad_id", `${name} is not a date: ${v}`);
  return d;
}

/** Structured params only: no raw IMAP query reaches the server. */
export function toImapSearch(p: SearchParams) {
  const q: Record<string, unknown> = {};
  if (p.from) q.from = p.from;
  if (p.to) q.to = p.to;
  if (p.subject) q.subject = p.subject;
  if (p.text) q.text = p.text;
  const since = parseDate("since", p.since);
  const before = parseDate("before", p.before);
  if (since) q.since = since;
  if (before) q.before = before;
  if (p.unread) q.seen = false;
  if (Object.keys(q).length === 0) q.all = true;
  return q;
}

/** Newest first; the cursor is the lowest UID already returned. */
export function pageUids(uids: number[], limit: number, cursor?: string) {
  let below = Number.POSITIVE_INFINITY;
  if (cursor !== undefined) {
    below = Number(cursor);
    if (!Number.isInteger(below) || below < 1)
      throw new MailError("bad_cursor", `Bad cursor: ${cursor}`);
  }
  const sorted = uids.filter((u) => u < below).sort((a, b) => b - a);
  const items = sorted.slice(0, limit);
  const last = items.at(-1);
  return { uids: items, nextCursor: sorted.length > limit && last ? String(last) : undefined };
}

const iso = (d: Date | string | undefined) => (d ? new Date(d).toISOString() : undefined);

const clampLimit = (n?: number) => Math.min(Math.max(n ?? DEFAULT_LIMIT, 1), MAX_LIMIT);

const addrs = (list?: MessageEnvelopeObject["from"]): Address[] =>
  (list ?? []).map((a) => ({ name: a.name || undefined, address: a.address }));

function splitRefs(raw: string | undefined): string[] {
  return raw ? (raw.match(/<[^>]+>/g) ?? []) : [];
}

function headerValue(headers: Buffer | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const unfolded = headers.toString("utf8").replace(/\r?\n[ \t]+/g, " ");
  const re = new RegExp(`^${name}:\\s*(.*)$`, "im");
  return re.exec(unfolded)?.[1]?.trim();
}

// --- client -----------------------------------------------------------------------------------

export interface MailClient {
  listFolders(): Promise<Folder[]>;
  listMessages(p: {
    folder?: string;
    limit?: number;
    cursor?: string;
  }): Promise<Page<MessageSummary>>;
  searchMessages(p: SearchParams): Promise<Page<MessageSummary>>;
  readMessage(id: string, maxChars?: number): Promise<FullMessage>;
  getThread(id: string): Promise<MessageSummary[]>;
  listAttachments(id: string): Promise<Attachment[]>;
  /** Appends a draft to the Drafts folder, from the logged-in address. Nothing is sent. */
  saveDraft(d: DraftInput): Promise<{ id?: string }>;
  roleOf(path: string): Promise<FolderRole>;
  close(): Promise<void>;
}

export function createMailClient(getCredentials: () => Promise<ImapCredentials>): MailClient {
  // shortcut: one IMAP connection, commands queue on imapflow's mailbox lock; add a pool if it gets slow.
  let conn: ImapFlow | undefined;
  let connecting: Promise<ImapFlow> | undefined;
  let folderCache: { at: number; folders: Folder[] } | undefined;
  let username = "";

  async function connect(): Promise<ImapFlow> {
    if (conn?.usable) return conn;
    connecting ??= (async () => {
      const c = await getCredentials();
      username = c.username;
      const client = new ImapFlow({
        host: c.host,
        port: c.port,
        secure: c.secure ?? false,
        auth: { user: c.username, pass: c.password },
        // An IP host is checked against the cert's IP SAN; SNI must not carry an IP.
        tls: c.ca ? { ca: c.ca, ...(isIP(c.host) ? {} : { servername: c.host }) } : undefined,
        logger: false,
      });
      client.on("error", () => {
        conn = undefined;
      });
      client.on("close", () => {
        conn = undefined;
      });
      await client.connect();
      conn = client;
      return client;
    })().finally(() => {
      connecting = undefined;
    });
    return connecting;
  }

  async function listFolders(): Promise<Folder[]> {
    if (folderCache && folderCache.at > Date.now() - 60_000) return folderCache.folders;
    const c = await connect();
    const list = await c.list({ statusQuery: { messages: true, unseen: true } });
    const folders = list.map((f) => ({
      path: f.path,
      name: f.name,
      role:
        (f.specialUse && ROLES[f.specialUse]) ||
        (f.path.toUpperCase() === "INBOX" ? "inbox" : "other"),
      messages: f.status?.messages,
      unread: f.status?.unseen,
    })) satisfies Folder[];
    folderCache = { at: Date.now(), folders };
    return folders;
  }

  async function roleOf(path: string): Promise<FolderRole> {
    return (await listFolders()).find((f) => f.path === path)?.role ?? "other";
  }

  async function pathFor(role: FolderRole): Promise<string | undefined> {
    return (await listFolders()).find((f) => f.role === role)?.path;
  }

  async function defaultSearchFolder() {
    return (await pathFor("all")) ?? "INBOX";
  }

  async function withFolder<T>(
    folder: string,
    fn: (c: ImapFlow, uidValidity: bigint) => Promise<T>,
  ) {
    const c = await connect();
    const lock = await c.getMailboxLock(folder, { readOnly: true });
    try {
      const mb = c.mailbox;
      if (!mb) throw new MailError("not_found", `Folder not found: ${folder}`);
      return await fn(c, mb.uidValidity);
    } finally {
      lock.release();
    }
  }

  async function summaries(c: ImapFlow, folder: string, uidValidity: bigint, uids: number[]) {
    if (uids.length === 0) return [];
    const out: MessageSummary[] = [];
    for await (const m of c.fetch(
      uids,
      { uid: true, envelope: true, flags: true, size: true, bodyStructure: true },
      { uid: true },
    )) {
      out.push({
        id: encodeId(folder, uidValidity, m.uid),
        messageId: m.envelope?.messageId,
        folder,
        date: iso(m.envelope?.date),
        from: addrs(m.envelope?.from),
        to: addrs(m.envelope?.to),
        cc: addrs(m.envelope?.cc),
        subject: m.envelope?.subject,
        unread: !m.flags?.has("\\Seen"),
        flagged: !!m.flags?.has("\\Flagged"),
        hasAttachments: attachmentsOf(m.bodyStructure).length > 0,
        size: m.size,
      });
    }
    const order = new Map(uids.map((u, i) => [u, i]));
    return out.sort(
      (a, b) => (order.get(decodeId(a.id).uid) ?? 0) - (order.get(decodeId(b.id).uid) ?? 0),
    );
  }

  async function searchPage(
    folder: string,
    query: Record<string, unknown>,
    limit?: number,
    cursor?: string,
  ) {
    return withFolder(folder, async (c, uidValidity) => {
      const found = (await c.search(query, { uid: true })) || [];
      const page = pageUids(found, clampLimit(limit), cursor);
      return {
        items: await summaries(c, folder, uidValidity, page.uids),
        nextCursor: page.nextCursor,
      };
    });
  }

  /** Runs fn with the message fetched, inside the folder lock (download needs the folder still selected). */
  async function withMessage<T>(
    id: string,
    fn: (c: ImapFlow, m: FetchMessageObject, folder: string) => Promise<T>,
  ): Promise<T> {
    const { folder, uidValidity, uid } = decodeId(id);
    return withFolder(folder, async (c, current) => {
      if (String(current) !== uidValidity)
        throw new MailError(
          "stale_id",
          "This message id is out of date. List or search again to get a fresh id.",
        );
      const m = await c.fetchOne(
        String(uid),
        {
          uid: true,
          envelope: true,
          flags: true,
          size: true,
          bodyStructure: true,
          headers: ["references", "in-reply-to"],
        },
        { uid: true },
      );
      if (!m)
        throw new MailError("not_found", "Message not found. It may have been moved or deleted.");
      return fn(c, m, folder);
    });
  }

  return {
    listFolders,
    roleOf,

    async listMessages({ folder = "INBOX", limit, cursor }) {
      return searchPage(folder, { all: true }, limit, cursor);
    },

    async searchMessages(p) {
      const folder = p.folder ?? (await defaultSearchFolder());
      return searchPage(folder, toImapSearch(p), p.limit, p.cursor);
    },

    async readMessage(id, maxChars = MAX_BODY_CHARS) {
      return withMessage(id, async (c, m, folder) => {
        const part = bodyPartOf(m.bodyStructure);
        let raw = "";
        if (part) {
          const dl = await c.download(String(m.uid), part.part, { uid: true });
          if ("content" in dl && dl.content) {
            const chunks: Buffer[] = [];
            for await (const ch of dl.content) chunks.push(ch as Buffer);
            raw = Buffer.concat(chunks).toString("utf8");
          }
        }
        const text = part?.html ? htmlToPlain(raw) : raw;
        const cut = truncate(text, maxChars);
        const attachments = attachmentsOf(m.bodyStructure);
        return {
          id,
          messageId: m.envelope?.messageId,
          folder,
          date: iso(m.envelope?.date),
          from: addrs(m.envelope?.from),
          to: addrs(m.envelope?.to),
          cc: addrs(m.envelope?.cc),
          subject: m.envelope?.subject,
          unread: !m.flags?.has("\\Seen"),
          flagged: !!m.flags?.has("\\Flagged"),
          hasAttachments: attachments.length > 0,
          size: m.size,
          // Some servers leave the envelope field empty; the header is the source of truth.
          inReplyTo: m.envelope?.inReplyTo || splitRefs(headerValue(m.headers, "in-reply-to"))[0],
          references: splitRefs(headerValue(m.headers, "references")),
          body: fence(cut.text),
          bodyFormat: part ? (part.html ? "html-converted" : "text") : "none",
          truncated: cut.truncated,
          attachments,
        };
      });
    },

    async getThread(id) {
      const m = await withMessage(id, async (_c, msg) => msg);
      const ids = new Set<string>([
        ...splitRefs(headerValue(m.headers, "references")),
        ...splitRefs(m.envelope?.inReplyTo || headerValue(m.headers, "in-reply-to")),
      ]);
      if (m.envelope?.messageId) ids.add(m.envelope.messageId);
      const folder = await defaultSearchFolder();
      const or = [...ids].flatMap((mid) => [
        { header: { "message-id": mid } },
        { header: { references: mid } },
        { header: { "in-reply-to": mid } },
      ]);
      if (or.length === 0) return [];
      return withFolder(folder, async (c, uidValidity) => {
        const found =
          (await c.search(or.length === 1 ? (or[0] as object) : { or }, { uid: true })) || [];
        const uids = [...new Set(found)].sort((a, b) => a - b).slice(-THREAD_LIMIT);
        const items = await summaries(c, folder, uidValidity, uids);
        return items.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
      });
    },

    async listAttachments(id) {
      return withMessage(id, async (_c, m) => attachmentsOf(m.bodyStructure));
    },

    async saveDraft(d) {
      const drafts =
        (await pathFor("drafts")) ?? (await listFolders()).find((f) => f.path === "Drafts")?.path;
      if (!drafts) throw new MailError("no_drafts_folder", "No Drafts folder found.");
      let threading: { inReplyTo?: string; references?: string[] } = {};
      if (d.inReplyTo) {
        const orig = await withMessage(d.inReplyTo, async (_c, m) => m);
        const mid = orig.envelope?.messageId;
        const refs = splitRefs(headerValue(orig.headers, "references"));
        threading = mid ? { inReplyTo: mid, references: [...refs, mid] } : {};
      }
      await connect(); // sets username
      const raw = await new MailComposer({
        from: username,
        to: d.to,
        cc: d.cc,
        subject: d.subject,
        text: d.body,
        inReplyTo: threading.inReplyTo,
        references: threading.references,
      })
        .compile()
        .build();
      const c = await connect();
      const res = await c.append(drafts, raw, ["\\Draft", "\\Seen"]);
      folderCache = undefined;
      return res && res.uid !== undefined && res.uidValidity !== undefined
        ? { id: encodeId(drafts, res.uidValidity, res.uid) }
        : {};
    },

    async close() {
      const c = conn;
      conn = undefined;
      await c?.logout().catch(() => undefined);
    },
  };
}
