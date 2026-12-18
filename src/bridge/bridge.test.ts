import { afterEach, describe, expect, it } from "vitest";
import {
  fakeScenario,
  fakeState,
  PROTON_PASS,
  PROTON_USER,
  superviseFake,
  TEST_CERT,
} from "../../test/bridge-harness.ts";
import type { FakeScenario } from "../../test/fake-bridge.ts";
import { NotLoggedInError, toStep } from "./controller.ts";
import { secret } from "./rpc.ts";
import type { BridgeSupervisor } from "./supervisor.ts";

describe("login event mapping", () => {
  it("maps every step", () => {
    expect(toStep({ event: "tfaRequested" })).toEqual({ step: "tfa" });
    expect(toStep({ event: "tfaOrFidoRequested" })).toEqual({ step: "tfa" });
    expect(toStep({ event: "twoPasswordRequested" })).toEqual({ step: "mailbox_password" });
    expect(toStep({ event: "hvRequested", hvRequested: { hvUrl: "u" } })).toEqual({
      step: "hv",
      hvUrl: "u",
    });
    expect(toStep({ event: "finished", finished: { userID: "x" } })).toEqual({
      step: "done",
      userId: "x",
    });
    expect(toStep({ event: "fidoRequested" })).toMatchObject({ step: "error", code: "FIDO_ONLY" });
    expect(toStep({ event: "error", error: { type: "FREE_USER", message: "" } })).toMatchObject({
      step: "error",
      message: expect.stringMatching(/paid Proton plan/),
    });
    expect(toStep({ event: "loginFidoTouchRequested" })).toBeUndefined();
  });
  it("base64-encodes secrets for Bridge", () => {
    expect(secret("pä ss").toString("utf8")).toBe(Buffer.from("pä ss").toString("base64"));
  });
});

describe("Bridge supervisor and login (fake Bridge)", () => {
  let sup: BridgeSupervisor | undefined;
  afterEach(async () => {
    await sup?.stop();
    sup = undefined;
  });
  async function start(over: Partial<FakeScenario> = {}) {
    const sc = fakeScenario(over);
    sup = superviseFake(sc);
    sup.start();
    return { sc, bridge: await sup.ready(20_000) };
  }

  it("connects over TLS with the token, then turns off auto-update and telemetry", async () => {
    const { sc, bridge } = await start();
    const st = fakeState(sc);
    expect(st).toMatchObject({ autoUpdate: false, telemetryDisabled: true });
    expect(st.calls).toEqual(expect.arrayContaining(["RunEventStream", "GuiReady"]));
    expect(bridge.hasUser()).toBe(false);
    expect(bridge.getStatus()).toMatchObject({ keychain: "pass-app", keychainMissing: false });
    await expect(bridge.imapCredentials()).rejects.toBeInstanceOf(NotLoggedInError);
  });

  it("password-only login gives IMAP credentials", async () => {
    const { bridge } = await start();
    expect(await bridge.login(PROTON_USER, PROTON_PASS)).toEqual({
      step: "done",
      userId: "user-1",
    });
    expect(bridge.hasUser()).toBe(true);
    expect(await bridge.imapCredentials()).toEqual({
      host: "127.0.0.1",
      port: 1143,
      secure: false,
      username: PROTON_USER,
      password: "bridge-generated-pw",
      ca: TEST_CERT,
    });
  });

  it("wrong password and free account fail with a readable message", async () => {
    const { bridge } = await start();
    expect(await bridge.login(PROTON_USER, "nope")).toMatchObject({
      step: "error",
      code: "USERNAME_PASSWORD_ERROR",
    });
    await sup?.stop();
    const free = await start({ free: true });
    expect(await free.bridge.login(PROTON_USER, PROTON_PASS)).toMatchObject({
      step: "error",
      code: "FREE_USER",
    });
  });

  it("2FA, retry on a wrong code, then mailbox password", async () => {
    const { bridge } = await start({ totp: "123456", mailboxPassword: "mbx" });
    expect(await bridge.login(PROTON_USER, PROTON_PASS)).toEqual({ step: "tfa" });
    expect(await bridge.submit2fa("000000")).toMatchObject({ step: "error", code: "TFA_ERROR" });
    // TFA_ERROR keeps the login alive, like Bridge: the next code can still be tried.
    expect(await bridge.submit2fa("123 456")).toEqual({ step: "mailbox_password" });
    expect(await bridge.submitMailboxPassword("wrong")).toMatchObject({
      code: "TWO_PASSWORDS_ERROR",
    });
    expect(await bridge.submitMailboxPassword("mbx")).toEqual({ step: "done", userId: "user-1" });
  });

  it("2FA then mailbox password", async () => {
    const { bridge } = await start({ totp: "123456", mailboxPassword: "mbx" });
    expect(await bridge.login(PROTON_USER, PROTON_PASS)).toEqual({ step: "tfa" });
    expect(await bridge.submit2fa("123 456")).toEqual({ step: "mailbox_password" });
    expect(await bridge.submitMailboxPassword("wrong")).toMatchObject({
      step: "error",
      code: "TWO_PASSWORDS_ERROR",
    });
  });

  it("CAPTCHA: shows the link, then retries with HV details", async () => {
    const { bridge } = await start({ hv: true });
    const step = await bridge.login(PROTON_USER, PROTON_PASS);
    expect(step).toMatchObject({ step: "hv", hvUrl: expect.stringContaining("verify.proton.me") });
    expect(await bridge.retryAfterHv()).toMatchObject({ step: "done" });
  });

  it("reconnects after Bridge restarts, with the new token", async () => {
    const { sc, bridge } = await start();
    await bridge.login(PROTON_USER, PROTON_PASS);
    const pid = sup?.pid;
    process.kill(pid ?? 0, "SIGKILL");
    await new Promise((r) => sup?.once("exit", r));
    const again = await sup?.ready(20_000);
    expect(sup?.pid).not.toBe(pid);
    expect(sup?.restartCount).toBe(1);
    expect(again?.hasUser()).toBe(true);
    expect((await again?.imapCredentials())?.password).toBe("bridge-generated-pw");
    expect(fakeState(sc).loggedIn).toBe(true);
  }, 30_000);

  it("logout removes the user", async () => {
    const { bridge } = await start();
    await bridge.login(PROTON_USER, PROTON_PASS);
    await bridge.logout();
    expect(bridge.hasUser()).toBe(false);
  });

  it("reports a missing keychain", async () => {
    const { bridge } = await start({ noKeychain: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(bridge.getStatus().keychainMissing).toBe(true);
  });
});
