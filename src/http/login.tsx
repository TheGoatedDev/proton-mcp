import type { FC, PropsWithChildren } from "hono/jsx";

const css = `
:root{color-scheme:light dark;--bg:#f6f7f9;--fg:#14171c;--muted:#5b6472;--card:#fff;--border:#d6dae1;--accent:#1f6feb;--accent-fg:#fff;--err-bg:#fdecec;--err:#a4161a;--note-bg:#eef4ff}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--fg:#e8eaef;--muted:#9aa3b2;--card:#171a21;--border:#2b303b;--accent:#4c8dff;--accent-fg:#0b0d12;--err-bg:#3a1416;--err:#ffb3b3;--note-bg:#16213a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:440px;margin:0 auto;padding:40px 16px}
h1{font-size:1.4rem;margin:0 0 4px}
p.sub{margin:0 0 24px;color:var(--muted)}
form{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:20px}
fieldset{border:0;padding:0;margin:0 0 20px}
legend{font-weight:600;margin-bottom:8px;padding:0}
label{display:block;font-weight:500;margin:12px 0 4px}
.hint{display:block;color:var(--muted);font-size:.875rem;margin-top:2px}
input[type=password],input[type=text],input[type=email]{width:100%;padding:10px 12px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
input:focus-visible,button:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.radios{display:flex;gap:16px}.radios label{display:flex;align-items:center;gap:6px;margin:0;font-weight:400}
button{width:100%;padding:12px;border:0;border-radius:8px;background:var(--accent);color:var(--accent-fg);font:inherit;font-weight:600;cursor:pointer;min-height:44px}
.error{background:var(--err-bg);color:var(--err);border-radius:8px;padding:10px 12px;margin-bottom:16px}
.step{color:var(--muted);font-size:.875rem;margin:0 0 4px}
a.button{display:block;text-align:center;text-decoration:none;padding:12px;border-radius:8px;border:1px solid var(--accent);color:var(--accent);font-weight:600;margin:12px 0}
.note{background:var(--note-bg);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:.925rem}
`;

const Layout: FC<PropsWithChildren<{ title: string }>> = ({ title, children }) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="robots" content="noindex" />
      <title>{title}</title>
      <style dangerouslySetInnerHTML={{ __html: css }} />
    </head>
    <body>
      <main>{children}</main>
    </body>
  </html>
);

export type Step = "admin" | "proton" | "tfa" | "mailbox_password" | "hv";

export interface StepProps {
  requestId: string;
  clientName: string;
  step: Step;
  error?: string;
  hvUrl?: string;
  username?: string;
  readonly?: boolean;
}

const TITLES: Record<Step, string> = {
  admin: "Connect Proton Mail",
  proton: "Log in to Proton",
  tfa: "Two-factor code",
  mailbox_password: "Mailbox password",
  hv: "Prove you're human",
};

interface FieldProps {
  id: string;
  label: string;
  type?: string;
  autocomplete: string;
  hint?: string;
  error?: boolean;
  value?: string;
  inputmode?: "numeric" | "text";
}

const Field: FC<FieldProps> = (p) => (
  <>
    <label for={p.id}>{p.label}</label>
    <input
      id={p.id}
      name={p.id}
      type={p.type ?? "password"}
      autocomplete={p.autocomplete}
      inputmode={p.inputmode}
      value={p.value}
      required
      spellcheck={false}
      aria-describedby={
        [p.hint && `${p.id}-hint`, p.error && "form-error"].filter(Boolean).join(" ") || undefined
      }
    />
    {p.hint && (
      <span class="hint" id={`${p.id}-hint`}>
        {p.hint}
      </span>
    )}
  </>
);

const BUTTON: Record<Step, string> = {
  admin: "Continue",
  proton: "Log in",
  tfa: "Continue",
  mailbox_password: "Unlock",
  hv: "I've solved it, continue",
};

/** One page per login step. The admin password comes first; Proton steps only when Bridge has no account. */
export const StepPage: FC<StepProps> = ({
  requestId,
  clientName,
  step,
  error,
  hvUrl,
  username,
  readonly = true,
}) => (
  <Layout title={TITLES[step]}>
    <h1>{TITLES[step]}</h1>
    <p class="sub">
      {readonly ? (
        <>
          <strong>{clientName}</strong> wants read-only access to your Proton Mail.
        </>
      ) : (
        <>
          <strong>{clientName}</strong> wants to read your Proton Mail and organise it: save drafts,
          move messages, star them and change labels. It cannot send or delete mail.
        </>
      )}
    </p>
    <form method="post" action="/authorize/login">
      {error && (
        <div class="error" role="alert" id="form-error">
          {error}
        </div>
      )}
      <input type="hidden" name="request_id" value={requestId} />
      <input type="hidden" name="step" value={step} />
      {step === "admin" && (
        <Field
          id="password"
          label="Admin password"
          autocomplete="current-password"
          error={!!error}
          hint="The password this server was set up with, not your Proton password."
        />
      )}
      {step === "proton" && (
        <>
          <p class="note">
            This server runs Proton Mail Bridge. Your Proton password goes to Bridge only. This
            server does not store it.
          </p>
          <Field
            id="username"
            label="Proton email or username"
            type="text"
            autocomplete="username"
            value={username}
            error={!!error}
          />
          <Field
            id="proton_password"
            label="Proton password"
            autocomplete="current-password"
            error={!!error}
          />
        </>
      )}
      {step === "tfa" && (
        <Field
          id="code"
          label="6-digit code"
          type="text"
          inputmode="numeric"
          autocomplete="one-time-code"
          hint="From your authenticator app."
          error={!!error}
        />
      )}
      {step === "mailbox_password" && (
        <Field
          id="mailbox_password"
          label="Mailbox password"
          autocomplete="off"
          hint="Your account uses a second password to unlock mail."
          error={!!error}
        />
      )}
      {step === "hv" && (
        <>
          <p class="note">
            Proton wants a CAPTCHA before this login. Open the link, solve it, then come back here.
          </p>
          <a class="button" href={hvUrl} target="_blank" rel="noopener noreferrer">
            Open Proton's CAPTCHA (new tab)
          </a>
        </>
      )}
      <button type="submit">{BUTTON[step]}</button>
    </form>
  </Layout>
);

export const LogoutPage: FC<{ error?: string; done?: boolean }> = ({ error, done }) => (
  <Layout title="Log out Proton Mail">
    <h1>Log out</h1>
    {done ? (
      <p class="sub" role="status">
        Bridge is logged out and every MCP client has lost access.
      </p>
    ) : (
      <>
        <p class="sub">Logs Proton Mail Bridge out and revokes every MCP client's access.</p>
        <form method="post" action="/admin/logout">
          {error && (
            <div class="error" role="alert" id="form-error">
              {error}
            </div>
          )}
          <Field
            id="password"
            label="Admin password"
            autocomplete="current-password"
            error={!!error}
          />
          <button type="submit">Log out everything</button>
        </form>
      </>
    )}
  </Layout>
);

export const MessagePage: FC<{ title: string; message: string }> = ({ title, message }) => (
  <Layout title={title}>
    <h1>{title}</h1>
    <p class="sub" role="alert">
      {message}
    </p>
  </Layout>
);
