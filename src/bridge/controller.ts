import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImapCredentials } from "../mail/client.ts";
import { type BridgeRpc, type LoginEvent, type StreamEvent, secret, type User } from "./rpc.ts";

export type LoginStep =
  | { step: "tfa" }
  | { step: "mailbox_password" }
  | { step: "hv"; hvUrl: string }
  | { step: "done"; userId: string }
  | { step: "error"; code: string; message: string };

export interface BridgeStatus {
  connected: boolean;
  keychainMissing: boolean;
  /** Bridge's keychain helper, e.g. "pass-app". Empty means it fell back to an unencrypted vault. */
  keychain?: string;
  user?: { id: string; state: User["state"]; addressCount: number };
  syncing: boolean;
  syncProgress?: number;
}

const LOGIN_EVENT_TIMEOUT_MS = 90_000;
/** Bridge keeps the login open after these, so the user can try another code or password. */
export const RETRYABLE = new Set(["TFA_ERROR", "TWO_PASSWORDS_ERROR"]);

const ERROR_TEXT: Record<string, string> = {
  USERNAME_PASSWORD_ERROR: "Wrong Proton username or password.",
  FREE_USER: "Proton Mail Bridge needs a paid Proton plan. Free accounts can't use it.",
  CONNECTION_ERROR:
    "Bridge couldn't reach Proton. Check the server's internet connection and try again.",
  TFA_ERROR: "That 2FA code was wrong. Try the next code.",
  TFA_ABORT: "2FA failed. Start the login again.",
  TWO_PASSWORDS_ERROR: "Wrong mailbox password.",
  TWO_PASSWORDS_ABORT: "Mailbox password failed. Start the login again.",
  HV_ERROR: "Proton didn't accept the CAPTCHA. Start the login again.",
  FIDO_PIN_INVALID: "Security-key login isn't supported here. Use an authenticator app code.",
  FIDO_PIN_BLOCKED: "Security-key login isn't supported here. Use an authenticator app code.",
  FIDO_ERROR: "Security-key login isn't supported here. Use an authenticator app code.",
};

/** Maps a Bridge login event to the next step of our login page. */
export function toStep(ev: LoginEvent): LoginStep | undefined {
  switch (ev.event) {
    case "tfaRequested":
    case "tfaOrFidoRequested":
      return { step: "tfa" };
    case "twoPasswordRequested":
      return { step: "mailbox_password" };
    case "hvRequested":
      return { step: "hv", hvUrl: ev.hvRequested?.hvUrl ?? "" };
    case "finished":
      return { step: "done", userId: ev.finished?.userID ?? "" };
    case "alreadyLoggedIn":
      return { step: "done", userId: ev.alreadyLoggedIn?.userID ?? "" };
    case "fidoRequested":
      return {
        step: "error",
        code: "FIDO_ONLY",
        message:
          "This account only allows security-key 2FA, which isn't supported here. Add an authenticator app in Proton's settings.",
      };
    case "error": {
      const code = ev.error?.type ?? "UNKNOWN";
      return {
        step: "error",
        code,
        message: ERROR_TEXT[code] ?? (ev.error?.message || "Login failed."),
      };
    }
    default:
      return undefined; // FIDO touch events and the like: not a step.
  }
}

/**
 * One connection to one running Bridge: keeps the event stream open, answers login steps,
 * and hands out IMAP credentials for the logged-in user.
 */
export class BridgeController extends EventEmitter {
  private stream?: ReturnType<BridgeRpc["RunEventStream"]>;
  private status: BridgeStatus = { connected: false, keychainMissing: false, syncing: false };
  private creds?: Promise<ImapCredentials>;
  private pendingLogin?: { username: string; password: string };

  constructor(private readonly rpc: BridgeRpc) {
    super();
  }

  /** Opens the event stream, tells Bridge the frontend is ready, and turns off auto-update and telemetry. */
  async start(): Promise<void> {
    this.stream = this.rpc.RunEventStream({ ClientPlatform: "proton-mcp" });
    this.stream.on("data", (ev: StreamEvent) => this.onEvent(ev));
    this.stream.on("error", (err: Error) => this.emit("streamError", err));
    this.stream.on("end", () => this.emit("streamEnd"));
    await this.rpc.GuiReady();
    // A server that updates itself would run code we didn't pin; Proton telemetry is off for privacy.
    if ((await this.rpc.IsAutomaticUpdateOn()).value)
      await this.rpc.SetIsAutomaticUpdateOn({ value: false });
    if (!(await this.rpc.IsTelemetryDisabled()).value)
      await this.rpc.SetIsTelemetryDisabled({ value: true });
    this.status.keychain = (await this.rpc.CurrentKeychain()).value;
    if (!this.status.keychain) this.status.keychainMissing = true;
    this.status.connected = true;
    await this.refreshUser();
  }

  stop() {
    this.status.connected = false;
    this.stream?.cancel();
    this.rpc.close();
  }

  getStatus(): BridgeStatus {
    return { ...this.status, user: this.status.user && { ...this.status.user } };
  }

  private onEvent(ev: StreamEvent) {
    if (ev.event === "login" && ev.login) {
      this.emit("login", ev.login);
    } else if (ev.event === "keychain" && ev.keychain?.event === "hasNoKeychain") {
      this.status.keychainMissing = true;
      this.emit("keychainMissing");
    } else if (ev.event === "user" && ev.user) {
      const u = ev.user;
      if (u.syncStartedEvent) this.status.syncing = true;
      if (u.syncProgressEvent) this.status.syncProgress = u.syncProgressEvent.progress;
      if (u.syncFinishedEvent) {
        this.status.syncing = false;
        this.status.syncProgress = 1;
      }
      if (u.event === "userDisconnected" || u.event === "userChanged") {
        this.creds = undefined;
        void this.refreshUser().catch(() => undefined);
      }
    }
  }

  async refreshUser(): Promise<User | undefined> {
    const { users = [] } = await this.rpc.GetUserList();
    const user = users[0];
    this.status.user = user && {
      id: user.id,
      state: user.state,
      addressCount: user.addresses.length,
    };
    return user;
  }

  hasUser(): boolean {
    return this.status.user?.state === "CONNECTED";
  }

  private nextLoginStep(): Promise<LoginStep> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.off("login", onLogin);
        resolve({
          step: "error",
          code: "TIMEOUT",
          message: "Bridge didn't answer in time. Try again.",
        });
      }, LOGIN_EVENT_TIMEOUT_MS);
      const onLogin = (ev: LoginEvent) => {
        const step = toStep(ev);
        if (!step) return;
        clearTimeout(timer);
        this.off("login", onLogin);
        resolve(step);
      };
      this.on("login", onLogin);
    });
  }

  private async after(call: Promise<unknown>): Promise<LoginStep> {
    const next = this.nextLoginStep();
    await call;
    const step = await next;
    if (step.step === "done") {
      this.pendingLogin = undefined;
      this.creds = undefined;
      await this.refreshUser();
    } else if (step.step === "error" && !RETRYABLE.has(step.code)) {
      this.pendingLogin = undefined;
    }
    return step;
  }

  /** Step 1. The password stays in memory only until the login ends (needed to retry after a CAPTCHA). */
  login(username: string, password: string): Promise<LoginStep> {
    this.pendingLogin = { username, password };
    return this.after(this.rpc.Login({ username, password: secret(password) }));
  }

  /** After the user solved the CAPTCHA at hvUrl. */
  retryAfterHv(): Promise<LoginStep> {
    const p = this.pendingLogin;
    if (!p)
      return Promise.resolve({
        step: "error",
        code: "NO_LOGIN",
        message: "Start the login again.",
      });
    return this.after(
      this.rpc.Login({ username: p.username, password: secret(p.password), useHvDetails: true }),
    );
  }

  submit2fa(code: string): Promise<LoginStep> {
    const p = this.pendingLogin;
    if (!p)
      return Promise.resolve({
        step: "error",
        code: "NO_LOGIN",
        message: "Start the login again.",
      });
    return this.after(
      this.rpc.Login2FA({ username: p.username, password: secret(code.replace(/\s/g, "")) }),
    );
  }

  submitMailboxPassword(mailboxPassword: string): Promise<LoginStep> {
    const p = this.pendingLogin;
    if (!p)
      return Promise.resolve({
        step: "error",
        code: "NO_LOGIN",
        message: "Start the login again.",
      });
    return this.after(
      this.rpc.Login2Passwords({ username: p.username, password: secret(mailboxPassword) }),
    );
  }

  async abortLogin(): Promise<void> {
    const p = this.pendingLogin;
    this.pendingLogin = undefined;
    if (p) await this.rpc.LoginAbort({ username: p.username }).catch(() => undefined);
  }

  /** Logs the user out of Bridge and removes their local data. */
  async logout(): Promise<void> {
    const user = await this.refreshUser();
    this.creds = undefined;
    if (!user) return;
    await this.rpc.LogoutUser({ value: user.id });
    await this.rpc.RemoveUser({ value: user.id });
    await this.refreshUser();
  }

  /** IMAP login for the connected user: primary address and Bridge's generated password, Bridge's cert as CA. */
  imapCredentials(): Promise<ImapCredentials> {
    this.creds ??= this.loadCredentials().catch((err) => {
      this.creds = undefined;
      throw err;
    });
    return this.creds;
  }

  private async loadCredentials(): Promise<ImapCredentials> {
    const listed = await this.refreshUser();
    if (listed?.state !== "CONNECTED") throw new NotLoggedInError();
    const user = await this.rpc.GetUser({ value: listed.id });
    const settings = await this.rpc.MailServerSettings();
    return {
      host: "127.0.0.1",
      port: settings.imapPort,
      secure: settings.useSSLForImap,
      username: user.addresses[0] ?? user.username,
      password: Buffer.from(user.password).toString("utf8"),
      ca: await this.exportCert(),
    };
  }

  /** ExportTLSCertificates writes the files asynchronously, so poll for them. */
  private async exportCert(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "bridge-cert-"));
    try {
      await this.rpc.ExportTLSCertificates({ value: dir });
      for (let i = 0; i < 50; i++) {
        const pem = await readFile(join(dir, "cert.pem"), "utf8").catch(() => "");
        if (pem.includes("END CERTIFICATE")) return pem;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("Bridge did not export its TLS certificate");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

export class NotLoggedInError extends Error {
  constructor() {
    super("No Proton account is logged in to Bridge. Reconnect this MCP server to log in.");
    this.name = "NotLoggedInError";
  }
}
