import { createHash, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  fakeScenario,
  PROTON_PASS,
  PROTON_USER,
  superviseFake,
} from "../../test/bridge-harness.ts";
import type { FakeScenario } from "../../test/fake-bridge.ts";
import { MESSAGES } from "../../test/fixtures.ts";
import {
  PASS as IMAP_PASS,
  USER as IMAP_USER,
  type Mailbox,
  seed,
  startGreenMail,
} from "../../test/greenmail.ts";
import type { BridgeSupervisor } from "../bridge/supervisor.ts";
import { hashPassword } from "../crypto.ts";
import { openDb } from "../db/client.ts";
import { tokens } from "../db/schema.ts";
import { createMailClient, type MailClient } from "../mail/client.ts";
import { createApp } from "./app.tsx";

const PUBLIC = "https://mail.example.test";
const PASSWORD = "correct horse battery staple";
const passwordHash = hashPassword(PASSWORD);

let box: Mailbox;
beforeAll(async () => {
  box = await startGreenMail();
  await seed(box.creds, MESSAGES, ["Archive2026"]);
}, 120_000);
afterAll(async () => box?.stop());

const running: { sup: BridgeSupervisor; mail: MailClient }[] = [];
afterEach(async () => {
  for (const r of running.splice(0)) {
    await r.mail.close();
    await r.sup.stop();
  }
});

async function setup(over: Partial<FakeScenario> = {}, readonly = true) {
  const sc = fakeScenario({
    imapPort: box.creds.port,
    imapPassword: IMAP_PASS,
    addresses: [IMAP_USER],
    ...over,
  });
  const sup = superviseFake(sc);
  sup.start();
  await sup.ready(20_000);
  // GreenMail listens on the container host, Bridge always says 127.0.0.1: swap the host in tests.
  const mail = createMailClient(async () => ({
    ...(await (await sup.ready()).imapCredentials()),
    host: box.creds.host,
  }));
  running.push({ sup, mail });
  const db = openDb(":memory:");
  let clock = Date.now();
  const { app } = createApp({
    db,
    adminPasswordHash: passwordHash,
    publicUrl: PUBLIC,
    bridge: sup,
    mail,
    readonly,
    now: () => clock,
  });
  const req = (path: string, init?: RequestInit) => app.request(new URL(path, PUBLIC), init);
  return { db, req, sup, advance: (ms: number) => (clock += ms) };
}
type Req = Awaited<ReturnType<typeof setup>>["req"];

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function register(req: Req, name = "Test Client") {
  const res = await req("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: ["http://localhost:9999/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string };
}

async function startAuthorize(req: Req, clientId: string, challenge: string) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://localhost:9999/callback",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st4te",
  });
  const res = await req(`/authorize?${q}`);
  expect(res.status).toBe(200);
  const html = await res.text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(html)?.[1];
  expect(requestId).toBeTruthy();
  return { html, requestId: requestId as string };
}

const post = (req: Req, fields: Record<string, string>, ip = "203.0.113.7") =>
  req("/authorize/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip },
    body: new URLSearchParams(fields).toString(),
  });

const stepOf = (html: string) => /name="step" value="([^"]+)"/.exec(html)?.[1];

async function exchange(req: Req, clientId: string, code: string, verifier: string) {
  const res = await req("/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: "http://localhost:9999/callback",
    }).toString(),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

const mcp = (req: Req, token: string | undefined, body: unknown) =>
  req("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

const callTool = async (
  req: Req,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) =>
  (await (
    await mcp(req, token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name, arguments: args },
    })
  ).json()) as {
    result: {
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
      content: { text: string }[];
    };
  };

async function redeem(req: Req, res: Response, clientId: string, verifier: string) {
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get("location") ?? "");
  expect(loc.searchParams.get("state")).toBe("st4te");
  const tok = await exchange(req, clientId, loc.searchParams.get("code") ?? "", verifier);
  expect(tok.status).toBe(200);
  return tok.body as { access_token: string; refresh_token: string; expires_in: string };
}

/** Admin password, then the Proton steps the scenario asks for. */
async function fullLogin(req: Req, extra: Record<string, string> = {}, name = "Test Client") {
  const { client_id } = await register(req, name);
  const { verifier, challenge } = pkce();
  const { requestId } = await startAuthorize(req, client_id, challenge);
  let res = await post(req, { request_id: requestId, step: "admin", password: PASSWORD });
  if (res.status === 200) {
    expect(stepOf(await res.text())).toBe("proton");
    res = await post(req, {
      request_id: requestId,
      step: "proton",
      username: PROTON_USER,
      proton_password: PROTON_PASS,
    });
  }
  if (res.status === 200 && extra.code) {
    res = await post(req, { request_id: requestId, step: "tfa", code: extra.code });
  }
  return { clientId: client_id, ...(await redeem(req, res, client_id, verifier)) };
}

describe("HTTP + OAuth + Proton login", () => {
  it("advertises OAuth metadata and rejects /mcp without a token", async () => {
    const s = await setup();
    const prm = await (await s.req("/.well-known/oauth-protected-resource/mcp")).json();
    expect(prm).toMatchObject({ resource: `${PUBLIC}/mcp`, authorization_servers: [PUBLIC] });
    const res = await mcp(s.req, undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("oauth-protected-resource/mcp");
  });

  it("healthz stays 200 while Bridge is down, with ok:false", async () => {
    const s = await setup();
    await s.sup.stop();
    const res = await s.req("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false, bridge: { connected: false } });
  });

  it("healthz reports Bridge state without personal data", async () => {
    const s = await setup();
    const body = await (await s.req("/healthz")).json();
    expect(body).toEqual({
      ok: true,
      bridge: {
        connected: true,
        loggedIn: false,
        syncing: false,
        keychainMissing: false,
        keychain: "pass-app",
      },
    });
  });

  it("first login: admin password, Proton login, 2FA, then mail tools work", async () => {
    const s = await setup({ totp: "424242" });
    const { access_token, expires_in } = await fullLogin(s.req, { code: "424242" });
    expect(Number(expires_in)).toBe(3600);
    const list = (await (
      await mcp(s.req, access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" })
    ).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((t) => t.name)).not.toContain("save_draft");
    const r = await callTool(s.req, access_token, "list_messages", { limit: 2 });
    expect(r.result.isError).toBeFalsy();
    expect(r.result.structuredContent?.items).toHaveLength(2);
  });

  it("a second client only needs the admin password", async () => {
    const s = await setup();
    await fullLogin(s.req);
    const { client_id } = await register(s.req, "second");
    const { verifier, challenge } = pkce();
    const { requestId } = await startAuthorize(s.req, client_id, challenge);
    const res = await post(s.req, { request_id: requestId, step: "admin", password: PASSWORD });
    await redeem(s.req, res, client_id, verifier);
  });

  it("wrong admin password, then lockout after 5 tries from one IP", async () => {
    const s = await setup();
    const { client_id } = await register(s.req, "Claude Code");
    const { html, requestId } = await startAuthorize(s.req, client_id, pkce().challenge);
    expect(html).toContain("<strong>Claude Code</strong>");
    for (let i = 0; i < 5; i++) {
      const r = await post(s.req, { request_id: requestId, step: "admin", password: "nope" });
      expect(r.status).toBe(401);
    }
    expect(
      (await post(s.req, { request_id: requestId, step: "admin", password: PASSWORD })).status,
    ).toBe(429);
    expect(
      (
        await post(
          s.req,
          { request_id: requestId, step: "admin", password: "nope" },
          "198.51.100.1",
        )
      ).status,
    ).toBe(401);
  });

  it("Proton steps cannot skip the admin password", async () => {
    const s = await setup();
    const { client_id } = await register(s.req);
    const { requestId } = await startAuthorize(s.req, client_id, pkce().challenge);
    const r = await post(s.req, {
      request_id: requestId,
      step: "proton",
      username: PROTON_USER,
      proton_password: PROTON_PASS,
    });
    expect(r.status).toBe(401);
    expect(s.sup.current()?.hasUser()).toBe(false);
  });

  it("wrong Proton password shows an error and stays on the Proton step", async () => {
    const s = await setup();
    const { client_id } = await register(s.req);
    const { requestId } = await startAuthorize(s.req, client_id, pkce().challenge);
    await post(s.req, { request_id: requestId, step: "admin", password: PASSWORD });
    const r = await post(s.req, {
      request_id: requestId,
      step: "proton",
      username: PROTON_USER,
      proton_password: "bad",
    });
    expect(r.status).toBe(400);
    const html = await r.text();
    expect(stepOf(html)).toBe("proton");
    expect(html).toContain("Wrong Proton username or password.");
    expect(html).not.toContain('bad"');
  });

  it("wrong 2FA code stays on the 2FA step and the next code works", async () => {
    const s = await setup({ totp: "111111" });
    const { client_id } = await register(s.req);
    const { verifier, challenge } = pkce();
    const { requestId } = await startAuthorize(s.req, client_id, challenge);
    await post(s.req, { request_id: requestId, step: "admin", password: PASSWORD });
    const tfa = await post(s.req, {
      request_id: requestId,
      step: "proton",
      username: PROTON_USER,
      proton_password: PROTON_PASS,
    });
    expect(stepOf(await tfa.text())).toBe("tfa");
    const wrong = await post(s.req, { request_id: requestId, step: "tfa", code: "999999" });
    expect(wrong.status).toBe(400);
    expect(stepOf(await wrong.text())).toBe("tfa");
    await redeem(
      s.req,
      await post(s.req, { request_id: requestId, step: "tfa", code: "111111" }),
      client_id,
      verifier,
    );
  });

  it("mailbox password step", async () => {
    const s = await setup({ mailboxPassword: "unlock-me" });
    const { client_id } = await register(s.req);
    const { verifier, challenge } = pkce();
    const { requestId } = await startAuthorize(s.req, client_id, challenge);
    await post(s.req, { request_id: requestId, step: "admin", password: PASSWORD });
    const mbx = await post(s.req, {
      request_id: requestId,
      step: "proton",
      username: PROTON_USER,
      proton_password: PROTON_PASS,
    });
    expect(stepOf(await mbx.text())).toBe("mailbox_password");
    await redeem(
      s.req,
      await post(s.req, {
        request_id: requestId,
        step: "mailbox_password",
        mailbox_password: "unlock-me",
      }),
      client_id,
      verifier,
    );
  });

  it("CAPTCHA step shows Proton's link and continues after it", async () => {
    const s = await setup({ hv: true });
    const { client_id } = await register(s.req);
    const { verifier, challenge } = pkce();
    const { requestId } = await startAuthorize(s.req, client_id, challenge);
    await post(s.req, { request_id: requestId, step: "admin", password: PASSWORD });
    const hv = await post(s.req, {
      request_id: requestId,
      step: "proton",
      username: PROTON_USER,
      proton_password: PROTON_PASS,
    });
    const html = await hv.text();
    expect(stepOf(html)).toBe("hv");
    expect(html).toContain("https://verify.proton.me/?methods=captcha&amp;token=fake");
    await redeem(
      s.req,
      await post(s.req, { request_id: requestId, step: "hv" }),
      client_id,
      verifier,
    );
  });

  it("free accounts get a clear message", async () => {
    const s = await setup({ free: true });
    const { client_id } = await register(s.req);
    const { requestId } = await startAuthorize(s.req, client_id, pkce().challenge);
    await post(s.req, { request_id: requestId, step: "admin", password: PASSWORD });
    const r = await post(s.req, {
      request_id: requestId,
      step: "proton",
      username: PROTON_USER,
      proton_password: PROTON_PASS,
    });
    expect(await r.text()).toContain("paid Proton plan");
  });

  it("tokens are stored only as hashes; refresh works after expiry", async () => {
    const s = await setup();
    const { access_token, refresh_token, clientId } = await fullLogin(s.req);
    const hashes = s.db
      .select()
      .from(tokens)
      .all()
      .map((t) => t.tokenHash);
    expect(hashes).not.toContain(access_token);
    expect(hashes).not.toContain(refresh_token);
    s.advance(3600_000 + 1000);
    const ping = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await mcp(s.req, access_token, ping)).status).toBe(401);
    const res = await s.req("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token,
        client_id: clientId,
      }).toString(),
    });
    expect(res.status).toBe(200);
    const fresh = (await res.json()) as { access_token: string };
    expect((await mcp(s.req, fresh.access_token, ping)).status).toBe(200);
  });

  it("admin logout revokes every token and signs Bridge out", async () => {
    const s = await setup();
    const { access_token } = await fullLogin(s.req);
    const logout = (password: string) =>
      s.req("/admin/logout", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": "203.0.113.50",
        },
        body: new URLSearchParams({ password }).toString(),
      });
    expect((await logout("nope")).status).toBe(401);
    expect((await logout(PASSWORD)).status).toBe(200);
    expect(
      (await mcp(s.req, access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status,
    ).toBe(401);
    expect(s.sup.current()?.hasUser()).toBe(false);
  });

  it("READONLY=false adds save_draft", async () => {
    const s = await setup({}, false);
    const { access_token } = await fullLogin(s.req);
    const list = (await (
      await mcp(s.req, access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" })
    ).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "save_draft",
        "move_message",
        "set_starred",
        "add_label",
        "remove_label",
      ]),
    );
  });

  it("login page says what access a client gets", async () => {
    const ro = await setup();
    const roClient = await register(ro.req);
    expect((await startAuthorize(ro.req, roClient.client_id, pkce().challenge)).html).toMatch(
      /read-only access/,
    );
    const rw = await setup({}, false);
    const rwClient = await register(rw.req);
    const { html } = await startAuthorize(rw.req, rwClient.client_id, pkce().challenge);
    expect(html).not.toMatch(/read-only access/);
    expect(html).toMatch(/move messages/);
    expect(html).toMatch(/cannot send or delete/);
  });

  it("tools explain when Bridge has no account", async () => {
    const s = await setup();
    const { access_token } = await fullLogin(s.req);
    await s.sup.current()?.logout();
    const r = await callTool(s.req, access_token, "list_folders");
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0]?.text).toMatch(/No Proton account is logged in/);
  });
});
