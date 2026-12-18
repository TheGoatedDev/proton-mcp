import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeSupervisor } from "../src/bridge/supervisor.ts";
import type { FakeScenario } from "./fake-bridge.ts";

const fakePath = fileURLToPath(new URL("./fake-bridge.ts", import.meta.url));

export const PROTON_USER = "owner@proton.test";
export const PROTON_PASS = "correct horse battery";

export function fakeScenario(over: Partial<FakeScenario> = {}): FakeScenario {
  return {
    configDir: mkdtempSync(join(tmpdir(), "fake-bridge-")),
    username: PROTON_USER,
    password: PROTON_PASS,
    imapPort: 1143,
    imapPassword: "bridge-generated-pw",
    addresses: [PROTON_USER, "alias@proton.test"],
    ...over,
  };
}

/** Runs the fake Bridge under the real supervisor, as a child process. */
export function superviseFake(sc: FakeScenario) {
  return new BridgeSupervisor({
    command: process.execPath,
    args: ["--import", "tsx", fakePath],
    env: { ...process.env, FAKE_BRIDGE: JSON.stringify(sc) },
    configDir: sc.configDir,
    startTimeoutMs: 20_000,
  });
}

export const fakeState = (sc: FakeScenario) =>
  JSON.parse(readFileSync(join(sc.configDir, "fake-state.json"), "utf8")) as {
    loggedIn: boolean;
    autoUpdate: boolean;
    telemetryDisabled: boolean;
    calls: string[];
  };

export const TEST_CERT = readFileSync(new URL("./certs/cert.pem", import.meta.url), "utf8");
