import type { AgentConfig } from "./config.js";
import { hostMetrics, containerStats } from "./metrics.js";
import { loadSpec, containerStatus, start, type ServerSpec } from "./docker.js";
import { readdirSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AGENT_VERSION = (() => {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8")).version as string;
  } catch {
    return "0.0.0";
  }
})();

interface RecoveryConfig {
  enabled: boolean;
  delayMs: number;
  maxAttempts: number;
  cooldownMs: number;
  windowMs: number;
  stableMs: number;
}

function recoveryConfig(): RecoveryConfig {
  return {
    enabled: process.env.RECOVERY_ENABLED !== "false",
    delayMs: Number(process.env.RECOVERY_DELAY_MS ?? 30_000),
    maxAttempts: Number(process.env.RECOVERY_MAX_ATTEMPTS ?? 3),
    cooldownMs: Number(process.env.RECOVERY_COOLDOWN_MS ?? 300_000),
    windowMs: Number(process.env.RECOVERY_WINDOW_MS ?? 900_000),
    stableMs: Number(process.env.RECOVERY_STABLE_MS ?? 600_000),
  };
}

type ContainerState = "running" | "exited" | "missing" | "other" | "unknown";

interface TrackedServer {
  spec: ServerSpec;
  lastState: ContainerState | null;
  crashTimes: number[];
  lastRecoveryAt: number;
  recoveryTimer: NodeJS.Timeout | null;
  recovering: boolean;
  exhausted: boolean;
  stableSince: number | null;
}

export interface RecoveryEvent {
  uuid: string;
  action: "restart";
  attempt: number;
  result: "success" | "failed" | "exhausted" | "skipped";
  reason: string;
  at: string;
}

export class PanelReporter {
  private tracked = new Map<string, TrackedServer>();
  private timers: NodeJS.Timeout[] = [];
  private expectedStops = new Map<string, number>(); // uuid -> timestamp
  private recoveryQueue: RecoveryEvent[] = [];
  private rc = recoveryConfig();

  constructor(private config: AgentConfig) {}

  private authHeaders() {
    return { Authorization: `Bearer ${this.config.nodeSecret}`, "Content-Type": "application/json" };
  }

  private async post(pathname: string, body: unknown): Promise<boolean> {
    try {
      const res = await fetch(`${this.config.panelUrl}${pathname}`, {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  trackServer(spec: ServerSpec) {
    const existing = this.tracked.get(spec.uuid);
    if (existing) {
      existing.spec = spec;
      return;
    }
    this.tracked.set(spec.uuid, {
      spec,
      lastState: null,
      crashTimes: [],
      lastRecoveryAt: 0,
      recoveryTimer: null,
      recovering: false,
      exhausted: false,
      stableSince: null,
    });
    this.expectedStops.delete(spec.uuid);
  }

  untrack(uuid: string) {
    const t = this.tracked.get(uuid);
    if (t?.recoveryTimer) clearTimeout(t.recoveryTimer);
    this.tracked.delete(uuid);
    this.expectedStops.delete(uuid);
  }

  /** Call before agent-initiated stop/reinstall/delete so the exit isn't treated as a crash. */
  markExpectedStop(uuid: string) {
    this.expectedStops.set(uuid, Date.now());
  }

  start() {
    const dir = path.join(this.config.dataDir, "servers");
    if (existsSync(dir)) {
      for (const uuid of readdirSync(dir)) {
        const spec = loadSpec(this.config.dataDir, uuid);
        if (spec) this.trackServer(spec);
      }
    }

    this.timers.push(
      setInterval(() => void this.heartbeat(), this.config.heartbeatIntervalMs),
      setInterval(() => void this.reportMetrics(), this.config.metricsIntervalMs),
    );
    void this.heartbeat();
    console.log(`Reporting to panel at ${this.config.panelUrl} every ${this.config.heartbeatIntervalMs / 1000}s`);
  }

  stop() {
    this.timers.forEach(clearInterval);
    for (const t of this.tracked.values()) {
      if (t.recoveryTimer) clearTimeout(t.recoveryTimer);
    }
  }

  private pushEvent(e: Omit<RecoveryEvent, "at">) {
    this.recoveryQueue.push({ ...e, at: new Date().toISOString() });
    if (this.recoveryQueue.length > 100) this.recoveryQueue.splice(0, this.recoveryQueue.length - 100);
  }

  private isExpectedStop(uuid: string): boolean {
    const ts = this.expectedStops.get(uuid);
    if (ts === undefined) return false;
    if (Date.now() - ts > 120_000) {
      this.expectedStops.delete(uuid);
      return false;
    }
    return true;
  }

  private crashLoopActive(t: TrackedServer): boolean {
    const cutoff = Date.now() - this.rc.windowMs;
    t.crashTimes = t.crashTimes.filter((c) => c > cutoff);
    return t.crashTimes.length >= this.rc.maxAttempts;
  }

  private scheduleRecovery(uuid: string, t: TrackedServer, reason: string) {
    if (!this.rc.enabled || t.spec.crashRecovery === false || t.recovering || t.exhausted) return;
    if (this.crashLoopActive(t)) {
      t.exhausted = true;
      this.pushEvent({ uuid, action: "restart", attempt: t.crashTimes.length, result: "exhausted", reason: "crash-loop detected" });
      console.warn(`Recovery exhausted for ${uuid}: crash loop`);
      return;
    }
    if (Date.now() - t.lastRecoveryAt < this.rc.cooldownMs) {
      this.pushEvent({ uuid, action: "restart", attempt: 0, result: "skipped", reason: "cooldown active" });
      return;
    }
    if (t.recoveryTimer) return;

    t.recoveryTimer = setTimeout(() => {
      t.recoveryTimer = null;
      void this.attemptRecovery(uuid, t, reason);
    }, this.rc.delayMs);
  }

  private async attemptRecovery(uuid: string, t: TrackedServer, reason: string) {
    t.recovering = true;
    t.lastRecoveryAt = Date.now();
    const attempt = t.crashTimes.length;
    try {
      const st = await containerStatus(uuid);
      if (st === "running") {
        this.pushEvent({ uuid, action: "restart", attempt, result: "skipped", reason: "already running" });
        return;
      }
      await start(uuid);
      t.crashTimes.push(Date.now());
      this.pushEvent({ uuid, action: "restart", attempt, result: "success", reason });
      console.log(`Recovered ${uuid} (attempt ${attempt})`);
    } catch (e) {
      this.pushEvent({ uuid, action: "restart", attempt, result: "failed", reason: e instanceof Error ? e.message : String(e) });
      console.error(`Recovery failed for ${uuid}:`, e);
    } finally {
      t.recovering = false;
    }
  }

  private async heartbeat() {
    const host = hostMetrics();
    const dockerOk = host.dockerOk;

    const servers: Record<string, string> = {};
    for (const [uuid, t] of this.tracked) {
      let state: ContainerState;
      const stats = await containerStats(uuid);
      if (stats) {
        state = "running";
      } else {
        state = await containerStatus(uuid).catch(() => "unknown" as ContainerState);
      }
      servers[uuid] = state;

      // ---- crash detection & recovery ----
      const prev = t.lastState;
      t.lastState = state;

      if (state === "running") {
        // reset stability tracking; if it's been up past stableMs, clear crash history
        if (t.stableSince === null) t.stableSince = Date.now();
        else if (Date.now() - t.stableSince > this.rc.stableMs) {
          t.crashTimes = [];
          t.exhausted = false;
        }
        this.expectedStops.delete(uuid);
      } else {
        t.stableSince = null;
        const unexpectedExit =
          (state === "exited" || state === "missing") &&
          prev === "running" &&
          !this.isExpectedStop(uuid);
        if (unexpectedExit) {
          t.crashTimes.push(Date.now());
          this.scheduleRecovery(uuid, t, `container ${state} unexpectedly`);
        } else if (state === "exited" && prev !== "running" && prev !== null && !t.recovering && !t.exhausted && t.recoveryTimer === null) {
          // was already down before we started watching — still try recovery once
          this.scheduleRecovery(uuid, t, `container ${state} while tracked`);
        }
      }
    }

    const recoveries = this.recoveryQueue.splice(0);
    const ok = await this.post("/api/agent/heartbeat", {
      host,
      dockerOk,
      servers,
      recoveries,
      agentVersion: AGENT_VERSION,
      timestamp: new Date().toISOString(),
    });
    if (!ok) {
      // heartbeat failed — keep events for next attempt
      this.recoveryQueue.unshift(...recoveries);
      console.warn("Heartbeat to panel failed");
    }
  }

  private async reportMetrics() {
    const samples: { uuid: string; cpuPercent: number; memoryMb: number; netRxBytes: number; netTxBytes: number }[] = [];
    for (const [uuid] of this.tracked) {
      const s = await containerStats(uuid);
      if (s) {
        samples.push({
          uuid,
          cpuPercent: s.cpuPercent,
          memoryMb: s.memoryMb,
          netRxBytes: s.netRxBytes,
          netTxBytes: s.netTxBytes,
        });
      }
    }
    if (samples.length === 0) return;
    await this.post("/api/agent/metrics", { samples });
  }
}
