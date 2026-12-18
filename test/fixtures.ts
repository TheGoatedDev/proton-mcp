import { rfc822, type Seed } from "./greenmail.ts";

export const SECRET_SUBJECT = "Quarterly secret plan zebra";
export const SECRET_BODY = "The vault code is 4242-PLATYPUS";
export const SENDER = "alice@sender.test";

export const MESSAGES: Seed[] = [
  {
    raw: rfc822({
      from: `Alice <${SENDER}>`,
      subject: SECRET_SUBJECT,
      date: "Mon, 01 Dec 2026 10:00:00 +0000",
      messageId: "<root@sender.test>",
      body: SECRET_BODY,
    }),
    date: new Date("2026-12-01T10:00:00Z"),
    seen: true,
  },
  {
    raw: rfc822({
      from: "Bob <bob@other.test>",
      subject: `Re: ${SECRET_SUBJECT}`,
      date: "Tue, 02 Dec 2026 10:00:00 +0000",
      messageId: "<reply1@other.test>",
      inReplyTo: "<root@sender.test>",
      references: "<root@sender.test>",
      body: "Sounds good.",
    }),
    date: new Date("2026-12-02T10:00:00Z"),
  },
  {
    raw: rfc822({
      from: "News <news@letter.test>",
      subject: "HTML only newsletter",
      date: "Wed, 03 Dec 2026 10:00:00 +0000",
      messageId: "<news@letter.test>",
      html: '<html><body><h1>Big news</h1><p>Read <a href="https://x.test/a">more</a></p><img src="https://track.test/p.gif"></body></html>',
    }),
    date: new Date("2026-12-03T10:00:00Z"),
  },
  {
    raw: rfc822({
      from: `Alice <${SENDER}>`,
      subject: "Invoice attached",
      date: "Thu, 04 Dec 2026 10:00:00 +0000",
      messageId: "<invoice@sender.test>",
      body: "See attached.",
      attachment: { name: "invoice.pdf", type: "application/pdf", data: "%PDF-1.4 fake" },
    }),
    date: new Date("2026-12-04T10:00:00Z"),
  },
  {
    raw: rfc822({
      from: "Long <long@writer.test>",
      subject: "A very long message",
      date: "Fri, 05 Dec 2026 10:00:00 +0000",
      messageId: "<long@writer.test>",
      body: "x".repeat(30_000),
    }),
    date: new Date("2026-12-05T10:00:00Z"),
  },
  {
    folder: "Archive2026",
    raw: rfc822({
      from: "Carol <carol@c.test>",
      subject: "Archived note",
      date: "Sat, 06 Dec 2026 10:00:00 +0000",
      messageId: "<archived@c.test>",
      body: "old",
    }),
    date: new Date("2026-12-06T10:00:00Z"),
    seen: true,
  },
];
