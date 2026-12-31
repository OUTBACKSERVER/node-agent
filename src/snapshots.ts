import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { existsSync, mkdirSync, readdirSync, statSync, rmSync } from "node:fs";
import { containerStatus, loadSpec, saveSpec, serverDir, start, stop } from "./docker.js";

const execFileP = promisify(execFile);
const TAR_TIMEOUT_MS = 600_000;

// Snapshot names become filenames — keep them filesystem-safe.
export const SNAP_NAME_RE = /^[\w .\-()[\]]{1,64}$/;

function snapDir(dataDir: string, uuid: string) {
  return path.join(dataDir, "snapshots", uuid);
}

function snapPath(dataDir: string, uuid: string, name: string) {
  return path.join(snapDir(dataDir, uuid), `${name}.tar.gz`);
}

export function listSnapshots(dataDir: string, uuid: string) {
  const dir = snapDir(dataDir, uuid);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".tar.gz"))
    .map((f) => {
      const st = statSync(path.join(dir, f));
      return { name: f.slice(0, -".tar.gz".length), size: st.size, created: st.mtimeMs };
    })
    .sort((a, b) => b.created - a.created);
}

function assertSnapName(name: string) {
  if (!SNAP_NAME_RE.test(name)) {
    throw new Error("invalid snapshot name — letters, numbers, spaces, . _ - [ ] ( ) only, max 64 chars");
  }
}

// Live snapshots can capture a world mid-write — stop the container, tar, restart.
async function withStopped(uuid: string, fn: () => Promise<void>) {
  const wasRunning = (await containerStatus(uuid)) === "running";
  if (wasRunning) await stop(uuid);
  try {
    await fn();
  } finally {
    if (wasRunning) await start(uuid).catch((e) => console.error(`[agent] restart after snapshot op failed:`, e));
  }
}

export async function createSnapshot(dataDir: string, uuid: string, name: string) {
  assertSnapName(name);
  const dir = serverDir(dataDir, uuid);
  if (!existsSync(dir)) throw new Error("server data directory not found");
  mkdirSync(snapDir(dataDir, uuid), { recursive: true });
  const out = snapPath(dataDir, uuid, name);
  await withStopped(uuid, async () => {
    // spec.json is agent metadata, not server data — keep the live one.
    await execFileP(
      "tar",
      ["-czf", out, "-C", dir, "--exclude=./spec.json", "."],
      { timeout: TAR_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
    );
  });
  return { ok: true, size: statSync(out).size };
}

export async function restoreSnapshot(dataDir: string, uuid: string, name: string) {
  assertSnapName(name);
  const file = snapPath(dataDir, uuid, name);
  if (!existsSync(file)) throw new Error("snapshot not found");
  const spec = loadSpec(dataDir, uuid);
  const dir = serverDir(dataDir, uuid);
  await withStopped(uuid, async () => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    await execFileP("tar", ["-xzf", file, "-C", dir], {
      timeout: TAR_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
  });
  // spec.json is excluded from archives — restore the live spec so limits stay current.
  if (spec) saveSpec(dataDir, spec);
  return { ok: true };
}

export async function deleteSnapshot(dataDir: string, uuid: string, name: string) {
  assertSnapName(name);
  const file = snapPath(dataDir, uuid, name);
  if (existsSync(file)) rmSync(file, { force: true });
  return { ok: true };
}
