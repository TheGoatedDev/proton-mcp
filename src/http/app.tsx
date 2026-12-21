import { mcpAuthRouter, StreamableHTTPTransport } from "@hono/mcp";
import { httpInstrumentationMiddleware } from "@hono/otel";
import { trace } from "@opentelemetry/api";
import { type Context, Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import type { BridgeController, LoginStep } from "../bridge/controller.ts";
import { verifyPassword } from "../crypto.ts";
import type { Db } from "../db/client.ts";
import type { MailClient } from "../mail/client.ts";
import { createMcpServer, MailUnavailableError } from "../server.ts";
import { asRootEvent, event } from "../telemetry/event.ts";
import type { EventFields } from "../telemetry/fields.ts";
import { LogoutPage, MessagePage, type Step, StepPage } from "./login.tsx";
import { SqliteOAuthProvider } from "./oauth-provider.ts";

export interface BridgeHandle {
  /** The connected Bridge, or undefined while it is (re)starting. */
  current(): BridgeController | undefined;
}

export interface AppDeps {
  db: Db;
  adminPasswordHash: string;
  publicUrl: string;
  bridge: BridgeHandle;
  mail: MailClient;
  readonly?: boolean;
  now?: () => number;
}

export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_MS = 15 * 60_000;
/** Cap across all IPs: holds even if a request reaches the origin directly with a forged IP header. */
export const LOGIN_MAX_GLOBAL_FAILURES = 20;

function clientIp(c: { req: { header: (n: string) => string | undefined } }) {
  // Cloudflare sets CF-Connecting-IP and overwrites any client value. X-Forwarded-For is not used:
  // Traefik passes the client's own value through, so it is spoofable.
  return c.req.header("cf-connecting-ip") ?? c.req.header("x-real-ip") ?? "direct";
}

const STEPS = new Set<Step>(["admin", "proton", "tfa", "mailbox_password", "hv"]);

export function createApp(deps: AppDeps) {
  const now = deps.now ?? Date.now;
  const readonly = deps.readonly ?? true;
  const publicUrl = new URL(deps.publicUrl);
  const resourceUrl = new URL("/mcp", publicUrl);

  // --- login attempt limiter (admin password) ------------------------------------------------
  const failures = new Map<string, number[]>();
  const recentFailures = (ip: string) =>
    (failures.get(ip) ?? []).filter((t) => t > now() - LOGIN_WINDOW_MS);
  let globalFailures: number[] = [];
  const recentGlobalFailures = () => {
    globalFailures = globalFailures.filter((t) => t > now() - LOGIN_WINDOW_MS);
    return globalFailures.length;
  };
  const limited = (ip: string) =>
    recentFailures(ip).length >= LOGIN_MAX_FAILURES ||
    recentGlobalFailures() >= LOGIN_MAX_GLOBAL_FAILURES;
  const fail = (ip: string) => {
    failures.set(ip, [...recentFailures(ip), now()]);
    globalFailures.push(now());
  };

  /** Pending authorizations whose admin password was right; the Proton steps follow on the same request id. */
  const adminOk = new Set<string>();

  const provider = new SqliteOAuthProvider(deps.db, {
    now,
    renderLogin: (c, requestId, pending) =>
      c.html(
        <StepPage
          requestId={requestId}
          clientName={pending.client.client_name ?? "An MCP client"}
          step="admin"
          readonly={readonly}
        />,
      ),
  });

  const app = new Hono();

  // The request span is the wide event; strip the query so OAuth params never reach telemetry.
  app.use(
    httpInstrumentationMiddleware({
      captureRequestHeaders: ["user-agent", "content-type", "content-length"],
      getUrlFull: (c) => {
        const u = new URL(c.req.url);
        return `${publicUrl.origin}${u.pathname}`;
      },
    }),
  );
  app.use((_c, next) => asRootEvent(trace.getActiveSpan(), next));
  app.use(async (c, next) => {
    await next();
    // Login pages hold secrets in transit: never cache, never frame.
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
  });

  app.get("/", (c) =>
    c.text(
      `proton-mcp: ${readonly ? "read-only" : "read and organise (no sending)"} Proton Mail MCP server. Connect your MCP client to ${resourceUrl.href}`,
    ),
  );

  // Liveness of the gateway: always 200. Bridge state is in the body, because during a rolling
  // update the new container's Bridge waits for the old one to release its lock on the volume.
  app.get("/healthz", (c) => {
    const bridge = deps.bridge.current();
    const s = bridge?.getStatus();
    const ok = !!s?.connected && !s.keychainMissing;
    return c.json({
      ok,
      bridge: {
        connected: !!s?.connected,
        loggedIn: !!bridge?.hasUser(),
        syncing: !!s?.syncing,
        keychainMissing: !!s?.keychainMissing,
        keychain: s?.keychain ?? null,
      },
    });
  });

  app.route(
    "/",
    mcpAuthRouter({
      provider,
      issuerUrl: publicUrl.origin, // no trailing slash: issuer must match exactly
      resourceServerUrl: resourceUrl,
      scopesSupported: ["mail:read"],
      resourceName: readonly ? "Proton Mail (read-only)" : "Proton Mail (read and organise)",
    }),
  );

  const result = (r: EventFields["app.auth.result"]) => event.set({ "app.auth.result": r });

  app.post("/authorize/login", async (c) => {
    c.header("Cache-Control", "no-store");
    const ip = clientIp(c);
    const form = await c.req.parseBody();
    const field = (k: string) => (typeof form[k] === "string" ? (form[k] as string) : "");
    const requestId = field("request_id");
    const step = (STEPS.has(field("step") as Step) ? field("step") : "admin") as Step;
    event.set({ "app.auth.step": step });

    if (limited(ip)) {
      result("rate_limited");
      return c.html(
        <MessagePage
          title="Too many attempts"
          message="Too many failed logins from this address. Wait 15 minutes, then start again from your MCP client."
        />,
        429,
      );
    }

    const pending = provider.takePending(requestId);
    if (!pending) {
      adminOk.delete(requestId);
      result("expired_request");
      return c.html(
        <MessagePage
          title="Login link expired"
          message="This login request has expired. Start the connection again from your MCP client."
        />,
        400,
      );
    }
    const clientName = pending.client.client_name ?? "An MCP client";
    event.set({ "app.oauth.client_id": pending.client.client_id });
    const page = (
      s: Step,
      opts: { error?: string; hvUrl?: string; status?: 200 | 400 | 401 | 503 } = {},
    ) =>
      c.html(
        <StepPage
          requestId={requestId}
          clientName={clientName}
          step={s}
          error={opts.error}
          hvUrl={opts.hvUrl}
          readonly={readonly}
          username={field("username") || undefined}
        />,
        opts.status ?? 200,
      );
    const complete = () => {
      adminOk.delete(requestId);
      result("ok");
      return c.redirect(provider.completeAuthorization(requestId), 302);
    };

    if (step === "admin") {
      if (!verifyPassword(field("password"), deps.adminPasswordHash)) {
        fail(ip);
        result("bad_password");
        return page("admin", { error: "Wrong admin password.", status: 401 });
      }
      failures.delete(ip);
      adminOk.add(requestId);
    } else if (!adminOk.has(requestId)) {
      // A Proton step posted without the admin step first.
      result("bad_password");
      return page("admin", { error: "Enter the admin password first.", status: 401 });
    }

    const bridge = deps.bridge.current();
    if (!bridge) {
      result("bridge_unavailable");
      return page(step, {
        error: "Proton Mail Bridge is starting. Try again in a few seconds.",
        status: 503,
      });
    }
    if (step === "admin") {
      if (bridge.hasUser()) return complete();
      event.set({ "app.auth.result": "proton_step" });
      return page("proton");
    }

    let next: LoginStep;
    if (step === "proton")
      next = await bridge.login(field("username").trim(), field("proton_password"));
    else if (step === "tfa") next = await bridge.submit2fa(field("code"));
    else if (step === "mailbox_password")
      next = await bridge.submitMailboxPassword(field("mailbox_password"));
    else next = await bridge.retryAfterHv();

    event.set({
      "app.bridge.login_step": step,
      "app.bridge.login_result": next.step === "error" ? next.code : next.step,
    });
    switch (next.step) {
      case "done":
        return complete();
      case "tfa":
        result("proton_step");
        return page("tfa");
      case "mailbox_password":
        result("proton_step");
        return page("mailbox_password");
      case "hv":
        result("proton_step");
        return page("hv", { hvUrl: next.hvUrl });
      case "error": {
        result("proton_error");
        // Retryable errors stay on their step; anything else starts the Proton login again.
        const retryStep: Step =
          next.code === "TFA_ERROR"
            ? "tfa"
            : next.code === "TWO_PASSWORDS_ERROR"
              ? "mailbox_password"
              : "proton";
        return page(retryStep, { error: next.message, status: 400 });
      }
    }
  });

  app.get("/admin/logout", (c) => {
    c.header("Cache-Control", "no-store");
    return c.html(<LogoutPage />);
  });

  app.post("/admin/logout", async (c) => {
    c.header("Cache-Control", "no-store");
    const ip = clientIp(c);
    const form = await c.req.parseBody();
    if (limited(ip)) {
      result("rate_limited");
      return c.html(<LogoutPage error="Too many failed attempts. Wait 15 minutes." />, 429);
    }
    if (
      !verifyPassword(
        typeof form.password === "string" ? form.password : "",
        deps.adminPasswordHash,
      )
    ) {
      fail(ip);
      result("bad_password");
      return c.html(<LogoutPage error="Wrong admin password." />, 401);
    }
    failures.delete(ip);
    provider.revokeAll();
    await deps.mail.close();
    const bridge = deps.bridge.current();
    if (!bridge) {
      result("bridge_unavailable");
      return c.html(
        <LogoutPage error="Tokens are revoked, but Bridge is restarting. Log out again in a minute to sign Bridge out." />,
        503,
      );
    }
    await bridge.logout();
    result("ok");
    return c.html(<LogoutPage done />);
  });

  const getMail = () => {
    const bridge = deps.bridge.current();
    if (!bridge)
      throw new MailUnavailableError("Proton Mail Bridge is starting. Try again in a few seconds.");
    if (!bridge.hasUser())
      throw new MailUnavailableError(
        "No Proton account is logged in to Bridge. Reconnect this MCP server from your client to log in.",
      );
    return deps.mail;
  };

  const wwwAuth = (extra = "") =>
    `Bearer ${extra}resource_metadata="${new URL("/.well-known/oauth-protected-resource/mcp", publicUrl).href}"`;

  app.all(
    "/mcp",
    bearerAuth({
      verifyToken: async (token, c: Context) => {
        try {
          const info = await provider.verifyAccessToken(token);
          c.set("auth" as never, info as never);
          event.set({ "app.oauth.client_id": info.clientId });
          return true;
        } catch {
          return false;
        }
      },
      noAuthenticationHeader: { wwwAuthenticateHeader: wwwAuth() },
      invalidAuthenticationHeader: { wwwAuthenticateHeader: wwwAuth('error="invalid_token", ') },
      invalidTokenMessage: { error: "invalid_token" },
    }),
    async (c) => {
      // Stateless: one server + transport per request, sharing one IMAP connection.
      const server = createMcpServer({
        getMail,
        transport: "http",
        readonly,
      });
      // JSON responses: the request (and its span) stays open until the tool result is ready.
      const transport = new StreamableHTTPTransport({ enableJsonResponse: true });
      await server.connect(transport);
      return transport.handleRequest(c);
    },
  );

  return { app, provider };
}
