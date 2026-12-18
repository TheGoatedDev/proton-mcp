import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { z } from "zod";

/** Written by Bridge on every start to <config dir>/grpcServerConfig.json; cert and token change each time. */
export const ServerConfig = z.object({
  port: z.number().int().optional().default(0),
  cert: z.string().min(1),
  token: z.string().min(1),
  fileSocketPath: z.string().optional().default(""),
});
export type ServerConfig = z.infer<typeof ServerConfig>;

export function readServerConfig(path: string): ServerConfig {
  return ServerConfig.parse(JSON.parse(readFileSync(path, "utf8")));
}

// src/bridge and dist/bridge both sit two levels below proto/.
export const DEFAULT_PROTO_PATH = fileURLToPath(
  new URL("../../proto/bridge.proto", import.meta.url),
);

/** The subset of Bridge's gRPC API we call. Field names as in bridge.proto (keepCase). */
export interface BridgeRpc {
  GuiReady(): Promise<unknown>;
  Version(): Promise<{ value: string }>;
  Login(req: LoginRequest): Promise<unknown>;
  Login2FA(req: LoginRequest): Promise<unknown>;
  Login2Passwords(req: LoginRequest): Promise<unknown>;
  LoginAbort(req: { username: string }): Promise<unknown>;
  GetUserList(): Promise<{ users?: User[] }>;
  GetUser(req: { value: string }): Promise<User>;
  LogoutUser(req: { value: string }): Promise<unknown>;
  RemoveUser(req: { value: string }): Promise<unknown>;
  MailServerSettings(): Promise<ImapSmtpSettings>;
  ExportTLSCertificates(req: { value: string }): Promise<unknown>;
  SetIsAutomaticUpdateOn(req: { value: boolean }): Promise<unknown>;
  IsAutomaticUpdateOn(): Promise<{ value: boolean }>;
  SetIsTelemetryDisabled(req: { value: boolean }): Promise<unknown>;
  IsTelemetryDisabled(): Promise<{ value: boolean }>;
  CurrentKeychain(): Promise<{ value: string }>;
  StopEventStream(): Promise<unknown>;
  /** Server stream; Bridge allows only one at a time. */
  RunEventStream(req: { ClientPlatform: string }): grpc.ClientReadableStream<StreamEvent>;
  close(): void;
}

export interface LoginRequest {
  username: string;
  /** base64 of the secret: Bridge base64-decodes password, 2FA code and mailbox password. */
  password: Buffer;
  useHvDetails?: boolean;
}

export interface User {
  id: string;
  username: string;
  state: "SIGNED_OUT" | "LOCKED" | "CONNECTED";
  splitMode: boolean;
  password: Buffer;
  addresses: string[];
}

export interface ImapSmtpSettings {
  imapPort: number;
  smtpPort: number;
  useSSLForImap: boolean;
  useSSLForSmtp: boolean;
}

export type LoginErrorType =
  | "USERNAME_PASSWORD_ERROR"
  | "FREE_USER"
  | "CONNECTION_ERROR"
  | "TFA_ERROR"
  | "TFA_ABORT"
  | "TWO_PASSWORDS_ERROR"
  | "TWO_PASSWORDS_ABORT"
  | "HV_ERROR"
  | "FIDO_PIN_INVALID"
  | "FIDO_PIN_BLOCKED"
  | "FIDO_ERROR";

export interface LoginEvent {
  event?:
    | "error"
    | "tfaRequested"
    | "twoPasswordRequested"
    | "finished"
    | "alreadyLoggedIn"
    | "hvRequested"
    | "fidoRequested"
    | "tfaOrFidoRequested"
    | "loginFidoTouchRequested"
    | "loginFidoTouchCompleted"
    | "loginFidoPinRequired";
  error?: { type: LoginErrorType; message: string };
  finished?: { userID: string };
  alreadyLoggedIn?: { userID: string };
  hvRequested?: { hvUrl: string };
}

export interface StreamEvent {
  event?:
    | "app"
    | "login"
    | "update"
    | "cache"
    | "mailServerSettings"
    | "keychain"
    | "mail"
    | "user"
    | "genericError";
  login?: LoginEvent;
  keychain?: { event?: "changeKeychainFinished" | "hasNoKeychain" | "rebuildKeychain" };
  user?: {
    event?: string;
    syncStartedEvent?: { userID: string };
    syncFinishedEvent?: { userID: string };
    syncProgressEvent?: { userID: string; progress: number };
    userDisconnected?: { username: string };
  };
  app?: { event?: string; internetStatus?: { connected: boolean } };
}

const UNARY = [
  "GuiReady",
  "Version",
  "Login",
  "Login2FA",
  "Login2Passwords",
  "LoginAbort",
  "GetUserList",
  "GetUser",
  "LogoutUser",
  "RemoveUser",
  "MailServerSettings",
  "ExportTLSCertificates",
  "SetIsAutomaticUpdateOn",
  "IsAutomaticUpdateOn",
  "SetIsTelemetryDisabled",
  "IsTelemetryDisabled",
  "CurrentKeychain",
  "StopEventStream",
] as const;

export const LOAD_OPTIONS: protoLoader.Options = {
  keepCase: true,
  longs: Number,
  enums: String,
  defaults: true,
  oneofs: true,
};

export function loadBridgeService(protoPath = DEFAULT_PROTO_PATH) {
  const def = protoLoader.loadSync(protoPath, LOAD_OPTIONS);
  const pkg = grpc.loadPackageDefinition(def) as unknown as {
    grpc: { Bridge: grpc.ServiceClientConstructor };
  };
  return pkg.grpc.Bridge;
}

/**
 * Connects to Bridge the way its own GUI does: TLS even on the unix socket, the config's cert as the
 * only root, server name 127.0.0.1, and the token in `server-token` metadata on every call.
 */
export function connectBridge(config: ServerConfig, protoPath?: string): BridgeRpc {
  const Bridge = loadBridgeService(protoPath);
  const tls = grpc.credentials.createSsl(Buffer.from(config.cert));
  const token = grpc.credentials.createFromMetadataGenerator((_p, cb) => {
    const md = new grpc.Metadata();
    md.set("server-token", config.token);
    cb(null, md);
  });
  const target = config.fileSocketPath
    ? `unix:${config.fileSocketPath}`
    : `127.0.0.1:${config.port}`;
  const client = new Bridge(target, grpc.credentials.combineChannelCredentials(tls, token), {
    "grpc.ssl_target_name_override": "127.0.0.1",
    "grpc.default_authority": "127.0.0.1",
  }) as unknown as Record<string, (...a: unknown[]) => unknown> & grpc.Client;

  const rpc: Record<string, unknown> = {};
  for (const name of UNARY) {
    rpc[name] = (req: unknown = {}) =>
      new Promise((resolve, reject) => {
        const fn = client[name];
        if (!fn) return reject(new Error(`Bridge has no RPC ${name}`));
        fn.call(
          client,
          req,
          { deadline: Date.now() + 30_000 },
          (err: Error | null, res: unknown) => (err ? reject(err) : resolve(res)),
        );
      });
  }
  rpc.RunEventStream = (req: unknown) => client.RunEventStream?.call(client, req);
  rpc.close = () => client.close();
  return rpc as unknown as BridgeRpc;
}

/** Bridge expects every secret base64-encoded inside the `bytes` field. */
export const secret = (s: string) => Buffer.from(Buffer.from(s, "utf8").toString("base64"), "utf8");
