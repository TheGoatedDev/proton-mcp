// A stand-in for Proton Mail Bridge's gRPC frontend API, run as a child process like the real one.
// Scenario comes from FAKE_BRIDGE (JSON); state survives restarts in <configDir>/fake-state.json.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { DEFAULT_PROTO_PATH, LOAD_OPTIONS } from "../src/bridge/rpc.ts";

export interface FakeScenario {
  configDir: string;
  username: string;
  password: string;
  totp?: string;
  mailboxPassword?: string;
  hv?: boolean;
  free?: boolean;
  noKeychain?: boolean;
  imapPort: number;
  imapPassword: string;
  addresses: string[];
}

const sc = JSON.parse(process.env.FAKE_BRIDGE ?? "{}") as FakeScenario;
const certDir = new URL("./certs/", import.meta.url);
const cert = readFileSync(new URL("cert.pem", certDir));
const key = readFileSync(new URL("key.pem", certDir));
const statePath = join(sc.configDir, "fake-state.json");

interface State {
  loggedIn: boolean;
  autoUpdate: boolean;
  telemetryDisabled: boolean;
  calls: string[];
}
const state: State = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, "utf8"))
  : { loggedIn: false, autoUpdate: true, telemetryDisabled: false, calls: [] };
const save = () => writeFileSync(statePath, JSON.stringify(state));

const token = randomUUID();
const userId = "user-1";
let stream: grpc.ServerWritableStream<unknown, unknown> | undefined;
let stage: "idle" | "tfa" | "mailbox" | "hv" = "idle";
const decode = (b: Buffer) => Buffer.from(b.toString("utf8"), "base64").toString("utf8");
const send = (ev: unknown) => setTimeout(() => stream?.write(ev), 10);
const login = (event: Record<string, unknown>) => send({ login: event });
const finish = () => {
  stage = "idle";
  state.loggedIn = true;
  save();
  login({ finished: { userID: userId, wasSignedOut: false } });
};
const afterPassword = () => {
  if (sc.totp) {
    stage = "tfa";
    login({ tfaRequested: { username: sc.username } });
  } else afterTfa();
};
const afterTfa = () => {
  if (sc.mailboxPassword) {
    stage = "mailbox";
    login({ twoPasswordRequested: { username: sc.username } });
  } else finish();
};
const error = (type: string) => {
  stage = "idle";
  login({ error: { type, message: "" } });
};

type Handler = (req: Record<string, unknown>) => unknown;
const user = () => ({
  id: userId,
  username: sc.username,
  avatarText: "O",
  state: state.loggedIn ? "CONNECTED" : "SIGNED_OUT",
  splitMode: false,
  usedBytes: 0,
  totalBytes: 0,
  password: Buffer.from(sc.imapPassword),
  addresses: sc.addresses,
});
const empty = {};
const handlers: Record<string, Handler> = {
  GuiReady: () => {
    if (sc.noKeychain) send({ keychain: { hasNoKeychain: {} } });
    return { showSplashScreen: false };
  },
  Version: () => ({ value: "3.27.2-fake" }),
  IsAutomaticUpdateOn: () => ({ value: state.autoUpdate }),
  SetIsAutomaticUpdateOn: (r) => {
    state.autoUpdate = r.value as boolean;
    save();
    return empty;
  },
  IsTelemetryDisabled: () => ({ value: state.telemetryDisabled }),
  SetIsTelemetryDisabled: (r) => {
    state.telemetryDisabled = r.value as boolean;
    save();
    return empty;
  },
  CurrentKeychain: () => ({ value: "pass-app" }),
  Login: (r) => {
    if (r.username !== sc.username || decode(r.password as Buffer) !== sc.password) {
      error("USERNAME_PASSWORD_ERROR");
    } else if (sc.free) {
      error("FREE_USER");
    } else if (sc.hv && !r.useHvDetails) {
      stage = "hv";
      login({ hvRequested: { hvUrl: "https://verify.proton.me/?methods=captcha&token=fake" } });
    } else afterPassword();
    return empty;
  },
  Login2FA: (r) => {
    if (stage !== "tfa") error("TFA_ABORT");
    else if (decode(r.password as Buffer) !== sc.totp)
      login({ error: { type: "TFA_ERROR", message: "" } });
    else afterTfa();
    return empty;
  },
  Login2Passwords: (r) => {
    if (stage !== "mailbox") error("TWO_PASSWORDS_ABORT");
    else if (decode(r.password as Buffer) !== sc.mailboxPassword)
      login({ error: { type: "TWO_PASSWORDS_ERROR", message: "" } });
    else finish();
    return empty;
  },
  LoginAbort: () => {
    stage = "idle";
    return empty;
  },
  GetUserList: () => ({ users: state.loggedIn ? [user()] : [] }),
  GetUser: () => user(),
  LogoutUser: () => {
    state.loggedIn = false;
    save();
    return empty;
  },
  RemoveUser: () => empty,
  MailServerSettings: () => ({
    imapPort: sc.imapPort,
    smtpPort: 1025,
    useSSLForImap: false,
    useSSLForSmtp: false,
  }),
  ExportTLSCertificates: (r) => {
    setTimeout(() => {
      writeFileSync(join(r.value as string, "cert.pem"), cert);
      writeFileSync(join(r.value as string, "key.pem"), key);
    }, 20);
    return empty;
  },
  StopEventStream: () => {
    stream?.end();
    return empty;
  },
};

const def = protoLoader.loadSync(DEFAULT_PROTO_PATH, LOAD_OPTIONS);
const Bridge = (
  grpc.loadPackageDefinition(def) as unknown as { grpc: { Bridge: grpc.ServiceClientConstructor } }
).grpc.Bridge;

const authorized = (md: grpc.Metadata) => md.get("server-token")[0] === token;
const impl: grpc.UntypedServiceImplementation = {};
for (const name of Object.keys(Bridge.service)) {
  if (name === "RunEventStream") {
    impl[name] = (call: grpc.ServerWritableStream<unknown, unknown>) => {
      if (!authorized(call.metadata))
        return call.destroy(
          Object.assign(new Error("bad token"), { code: grpc.status.UNAUTHENTICATED }),
        );
      state.calls.push(name);
      stream = call;
    };
    continue;
  }
  impl[name] = (
    call: grpc.ServerUnaryCall<Record<string, unknown>, unknown>,
    cb: grpc.sendUnaryData<unknown>,
  ) => {
    if (!authorized(call.metadata))
      return cb({ code: grpc.status.UNAUTHENTICATED, message: "bad token" });
    const h = handlers[name];
    if (!h) return cb({ code: grpc.status.UNIMPLEMENTED, message: name });
    state.calls.push(name);
    save();
    cb(null, h(call.request));
  };
}

const server = new grpc.Server();
server.addService(Bridge.service, impl);
const socket = join(tmpdir(), `bridge-fake-${process.pid}`);
server.bindAsync(
  `unix:${socket}`,
  grpc.ServerCredentials.createSsl(null, [{ cert_chain: cert, private_key: key }], false),
  (err) => {
    if (err) throw err;
    mkdirSync(sc.configDir, { recursive: true });
    writeFileSync(
      join(sc.configDir, "grpcServerConfig.json"),
      JSON.stringify({ port: 0, cert: cert.toString(), token, fileSocketPath: socket }),
    );
  },
);
for (const sig of ["SIGTERM", "SIGINT"])
  process.on(sig, () => server.tryShutdown(() => process.exit(0)));
