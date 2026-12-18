import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { BridgeController } from "./controller.ts";
import { connectBridge, readServerConfig } from "./rpc.ts";

export interface SupervisorOptions {
  /** Bridge binary (or a fake in tests). */
  command: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  /** Bridge's config dir, where it writes grpcServerConfig.json. */
  configDir: string;
  protoPath?: string;
  /** Called with Bridge's stdout/stderr lines (startup logs only; Bridge logs no secrets at warn). */
  log?: (line: string) => void;
  startTimeoutMs?: number;
}

const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

/**
 * Starts Bridge as our child, reconnects after every start (new cert and token each time),
 * and restarts it with backoff when it exits.
 */
export class BridgeSupervisor extends EventEmitter {
  private child?: ChildProcess;
  private controller?: BridgeController;
  private stopped = false;
  private restarts = 0;
  private waiters: ((c: BridgeController) => void)[] = [];

  constructor(private readonly opts: SupervisorOptions) {
    super();
  }

  get restartCount() {
    return this.restarts;
  }

  /** The connected controller, or undefined while Bridge is (re)starting. */
  current(): BridgeController | undefined {
    return this.controller;
  }

  /** Resolves once Bridge is up and connected. */
  ready(timeoutMs = 60_000): Promise<BridgeController> {
    if (this.controller) return Promise.resolve(this.controller);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Bridge is not running")), timeoutMs);
      this.waiters.push((c) => {
        clearTimeout(t);
        resolve(c);
      });
    });
  }

  start() {
    this.stopped = false;
    void this.launch();
  }

  async stop() {
    this.stopped = true;
    this.controller?.stop();
    this.controller = undefined;
    const child = this.child;
    if (child && child.exitCode === null) {
      const exited = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }

  private configPath() {
    return join(this.opts.configDir, "grpcServerConfig.json");
  }

  get pid() {
    return this.child?.pid;
  }

  private async launch() {
    // A config left by an earlier run holds a dead token; remove it so we wait for the new one.
    rmSync(this.configPath(), { force: true });
    const args = [...(this.opts.args ?? []), "--grpc", "--parent-pid", String(process.pid)];
    const child = spawn(this.opts.command, args, {
      env: this.opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    for (const s of [child.stdout, child.stderr])
      s?.on("data", (b: Buffer) => {
        for (const line of b.toString("utf8").split("\n")) if (line.trim()) this.opts.log?.(line);
      });
    child.once("exit", (code, signal) => {
      this.controller?.stop();
      this.controller = undefined;
      this.emit("exit", { code, signal });
      if (this.stopped) return;
      const delay = BACKOFF_MS[Math.min(this.restarts, BACKOFF_MS.length - 1)] ?? 30_000;
      this.restarts++;
      setTimeout(() => !this.stopped && void this.launch(), delay);
    });

    try {
      const config = await this.waitForConfig(child);
      const controller = new BridgeController(connectBridge(config, this.opts.protoPath));
      controller.on("streamEnd", () => this.emit("streamEnd"));
      await controller.start();
      if (this.child !== child || child.exitCode !== null) return controller.stop();
      this.controller = controller;
      this.emit("ready", controller);
      for (const w of this.waiters.splice(0)) w(controller);
    } catch (err) {
      if (child.exitCode !== null || child.signalCode !== null) return; // exit already logged and retried
      this.emit("error", err);
      if (child.exitCode === null) child.kill("SIGTERM"); // exit handler restarts it
    }
  }

  private async waitForConfig(child: ChildProcess) {
    const deadline = Date.now() + (this.opts.startTimeoutMs ?? 60_000);
    while (Date.now() < deadline) {
      if (this.stopped) throw new Error("stopped");
      // This start died (e.g. another Bridge holds the lock); the exit handler retries.
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error("bridge exited before it was ready");
      try {
        if (existsSync(this.configPath())) return readServerConfig(this.configPath());
      } catch {
        // not written yet, or half-written
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("Bridge did not write grpcServerConfig.json in time");
  }
}
