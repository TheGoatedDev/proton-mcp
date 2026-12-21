import { ImapFlow } from "imapflow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Mailbox, rfc822, startGreenMail } from "../../test/greenmail.ts";
import { createMailClient, decodeId, kindOf, type MailClient } from "./client.ts";

describe("kindOf", () => {
  it("maps Bridge mailbox names to folder, label or system", () => {
    expect(kindOf("INBOX", "inbox", "/")).toBe("folder");
    expect(kindOf("Archive", "archive", "/")).toBe("folder");
    expect(kindOf("Folders/Work", "other", "/")).toBe("folder");
    expect(kindOf("Folders/Work/Q4", "other", "/")).toBe("folder");
    expect(kindOf("Labels/Important", "other", "/")).toBe("label");
    expect(kindOf("Labels.Important", "other", ".")).toBe("label");
    for (const [path, role] of [
      ["Trash", "trash"],
      ["Spam", "junk"],
      ["Sent", "sent"],
      ["Drafts", "drafts"],
      ["All Mail", "all"],
      ["Starred", "other"],
      ["Folders", "other"],
      ["Labels", "other"],
      ["Labels/", "other"],
      ["Labelsx/Foo", "other"],
    ] as const)
      expect(kindOf(path, role, "/"), path).toBe("system");
    expect(kindOf("Labels/Important", "other", undefined)).toBe("system");
  });
});

/**
 * GreenMail laid out like Bridge: Folders/*, Labels/*, All Mail, Trash, Spam. GreenMail keeps
 * real copies where Bridge keeps one message with labels, but the IMAP commands we send are the
 * ones Bridge maps to label, unlabel, move and star.
 */
describe("organising against an IMAP server", () => {
  let box: Mailbox;
  let mail: MailClient;
  let raw: ImapFlow;
  let delim: string;
  let WORK: string;
  let PERSONAL: string;
  let IMPORTANT: string;

  const msg = (n: string, subject = n) =>
    rfc822({
      from: "Alice <alice@sender.test>",
      subject,
      date: "Mon, 01 Dec 2026 10:00:00 +0000",
      messageId: `<${n}@sender.test>`,
      body: `body of ${n}`,
    });

  const midsIn = async (folder: string) => {
    const lock = await raw.getMailboxLock(folder, { readOnly: true });
    try {
      const out: string[] = [];
      const uids = (await raw.search({ all: true }, { uid: true })) || [];
      if (uids.length)
        for await (const m of raw.fetch(uids, { envelope: true }, { uid: true }))
          out.push(m.envelope?.messageId ?? "");
      return out.sort();
    } finally {
      lock.release();
    }
  };
  const idOf = async (folder: string, mid: string) => {
    const page = await mail.listMessages({ folder, limit: 50 });
    const m = page.items.find((x) => x.messageId === mid);
    if (!m) throw new Error(`${mid} not in ${folder}`);
    return m.id;
  };

  beforeAll(async () => {
    box = await startGreenMail();
    raw = new ImapFlow({
      host: box.creds.host,
      port: box.creds.port,
      secure: false,
      auth: { user: box.creds.username, pass: box.creds.password },
      logger: false,
    });
    await raw.connect();
    const inbox = (await raw.list()).find((f) => f.path === "INBOX");
    delim = inbox?.delimiter ?? ".";
    WORK = ["Folders", "Work"].join(delim);
    PERSONAL = ["Folders", "Personal"].join(delim);
    IMPORTANT = ["Labels", "Important"].join(delim);
    for (const f of [WORK, PERSONAL, IMPORTANT, "All Mail", "Trash", "Spam", "Drafts"])
      await raw.mailboxCreate(f);
    for (const n of ["move1", "move2", "star1", "label1", "label2", "keep1"])
      await raw.append("INBOX", msg(n));
    await raw.append("All Mail", msg("allmail1"));
    await raw.append(WORK, msg("allmail1"));
    await raw.append("Trash", msg("trashed1"));
    await raw.append("All Mail", msg("trashed1"));
    // Another client's pending deletion in the label mailbox: must survive our UID EXPUNGE.
    await raw.append(IMPORTANT, msg("other-deleted"), ["\\Deleted"]);
    await raw.append(IMPORTANT, msg("dup"));
    await raw.append(IMPORTANT, msg("dup"));
    await raw.append("INBOX", msg("dup"));
    mail = createMailClient(async () => box.creds);
  }, 120_000);
  afterAll(async () => {
    await mail?.close();
    await raw?.logout();
    await box?.stop();
  });

  it("server has the extensions the safe paths need", () => {
    expect(raw.capabilities.has("MOVE")).toBe(true);
    expect(raw.capabilities.has("UIDPLUS")).toBe(true);
  });

  it("lists kinds", async () => {
    const kinds = Object.fromEntries((await mail.listFolders()).map((f) => [f.path, f.kind]));
    expect(kinds).toMatchObject({
      INBOX: "folder",
      [WORK]: "folder",
      [IMPORTANT]: "label",
      "All Mail": "system",
      Trash: "system",
      Spam: "system",
    });
  });

  it("moves a message to a custom folder and returns its new id", async () => {
    const id = await idOf("INBOX", "<move1@sender.test>");
    const r = await mail.moveMessage(id, WORK);
    expect(r).toMatchObject({ folder: WORK, moved: true });
    expect(decodeId(r.id ?? "").folder).toBe(WORK);
    expect((await mail.readMessage(r.id ?? "")).body).toContain("body of move1");
    expect(await midsIn("INBOX")).not.toContain("<move1@sender.test>");
    expect(await midsIn(WORK)).toContain("<move1@sender.test>");
    await expect(mail.readMessage(id)).rejects.toMatchObject({ code: "not_found" });
  });

  it("is a no-op when the message is already there", async () => {
    const id = await idOf(WORK, "<move1@sender.test>");
    expect(await mail.moveMessage(id, WORK)).toEqual({ id, folder: WORK, moved: false });
  });

  it("finds the real folder for an id from All Mail", async () => {
    const id = await idOf("All Mail", "<allmail1@sender.test>");
    const r = await mail.moveMessage(id, PERSONAL);
    expect(r.moved).toBe(true);
    expect(await midsIn(WORK)).not.toContain("<allmail1@sender.test>");
    expect(await midsIn(PERSONAL)).toContain("<allmail1@sender.test>");
  });

  it("refuses Trash, Spam, Drafts, All Mail and labels as move targets", async () => {
    const id = await idOf("INBOX", "<move2@sender.test>");
    for (const target of ["Trash", "Spam", "Drafts", "All Mail", IMPORTANT])
      await expect(mail.moveMessage(id, target), target).rejects.toMatchObject({
        code: "not_allowed",
      });
    await expect(mail.moveMessage(id, "Nope")).rejects.toMatchObject({ code: "not_found" });
    expect(await midsIn("INBOX")).toContain("<move2@sender.test>");
    expect(await midsIn("Trash")).not.toContain("<move2@sender.test>");
  });

  it("will not move a message that is only in Trash", async () => {
    const id = await idOf("Trash", "<trashed1@sender.test>");
    await expect(mail.moveMessage(id, "INBOX")).rejects.toMatchObject({ code: "not_allowed" });
    const viaAll = await idOf("All Mail", "<trashed1@sender.test>");
    await expect(mail.moveMessage(viaAll, "INBOX")).rejects.toMatchObject({
      code: "not_allowed",
    });
  });

  it("stars and unstars", async () => {
    const id = await idOf("INBOX", "<star1@sender.test>");
    expect(await mail.setStarred(id, true)).toEqual({ starred: true });
    expect((await mail.readMessage(id)).flagged).toBe(true);
    await mail.setStarred(id, false);
    expect((await mail.readMessage(id)).flagged).toBe(false);
    expect((await mail.readMessage(id)).unread).toBe(true); // organising never marks read
  });

  it("star rejects stale and missing ids", async () => {
    const id = await idOf("INBOX", "<star1@sender.test>");
    const { folder, uid } = decodeId(id);
    await expect(mail.setStarred(`1.${uid}.${id.split(".")[2]}`, true)).rejects.toMatchObject({
      code: "stale_id",
    });
    const { uidValidity } = decodeId(id);
    await expect(
      mail.setStarred(`${uidValidity}.99999.${id.split(".")[2]}`, true),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(folder).toBe("INBOX");
  });

  it("adds a label and leaves the message in its folder", async () => {
    const id = await idOf("INBOX", "<label1@sender.test>");
    expect(await mail.addLabel(id, IMPORTANT)).toEqual({ changed: true });
    expect(await midsIn(IMPORTANT)).toContain("<label1@sender.test>");
    expect(await midsIn("INBOX")).toContain("<label1@sender.test>");
    expect(await mail.addLabel(id, IMPORTANT)).toEqual({ changed: false });
    expect((await midsIn(IMPORTANT)).filter((m) => m === "<label1@sender.test>")).toHaveLength(1);
  });

  it("refuses to use folders and system boxes as labels", async () => {
    const id = await idOf("INBOX", "<label2@sender.test>");
    for (const target of [WORK, "INBOX", "Trash", "Drafts", "Spam", "All Mail"]) {
      await expect(mail.addLabel(id, target), target).rejects.toMatchObject({
        code: "not_allowed",
      });
      await expect(mail.removeLabel(id, target), target).rejects.toMatchObject({
        code: "not_allowed",
      });
    }
    expect(await midsIn("Trash")).not.toContain("<label2@sender.test>");
    expect(await midsIn("INBOX")).toContain("<label2@sender.test>");
  });

  it("removes only the label, only for that message", async () => {
    const id = await idOf("INBOX", "<label1@sender.test>");
    expect(await mail.removeLabel(id, IMPORTANT)).toEqual({ changed: true });
    const left = await midsIn(IMPORTANT);
    expect(left).not.toContain("<label1@sender.test>");
    expect(left).toContain("<other-deleted@sender.test>"); // UID EXPUNGE, not EXPUNGE
    expect(await midsIn("INBOX")).toContain("<label1@sender.test>");
    expect(await mail.removeLabel(id, IMPORTANT)).toEqual({ changed: false });
  });

  it("works from an id in the label itself", async () => {
    const lid = await idOf("INBOX", "<label2@sender.test>");
    await mail.addLabel(lid, IMPORTANT);
    const inLabel = await idOf(IMPORTANT, "<label2@sender.test>");
    expect(await mail.removeLabel(inLabel, IMPORTANT)).toEqual({ changed: true });
    expect(await midsIn("INBOX")).toContain("<label2@sender.test>");
  });

  it("refuses to guess when two labelled messages share a Message-ID", async () => {
    const id = await idOf("INBOX", "<dup@sender.test>");
    await expect(mail.removeLabel(id, IMPORTANT)).rejects.toMatchObject({ code: "ambiguous" });
    expect((await midsIn(IMPORTANT)).filter((m) => m === "<dup@sender.test>")).toHaveLength(2);
  });

  it("saves drafts (existing tool, still works)", async () => {
    const saved = await mail.saveDraft({ to: ["bob@other.test"], subject: "Hi", body: "Draft" });
    expect(decodeId(saved.id ?? "").folder).toBe("Drafts");
    expect(await midsIn("INBOX")).toContain("<keep1@sender.test>");
  });
});
