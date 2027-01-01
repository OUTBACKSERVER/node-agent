import express from "express";
import https from "node:https";
import { readFileSync, existsSync, createWriteStream, mkdirSync, rmSync } from "node:fs";
import { spawn, execFile } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { loadConfig } from "./config.js";
import {
  provision, start, stop, restart, remove, updateResources, recreate,
  loadSpec, saveSpec, logs, listDir, readFile, writeFile, deletePath, extractZip,
  serverDir,
  type ServerSpec,
} from "./docker.js";
import { PanelReporter } from "./reporter.js";
import { createSnapshot, deleteSnapshot, listSnapshots, restoreSnapshot } from "./snapshots.js";

const config = loadConfig();
const reporter = new PanelReporter(config);
const app = express();
app.use(express.json({ limit: "25mb" }));

// ---- auth: every endpoint requires the node secret ----
app.use((req, res, next) => {
  const auth = req.headers.authorization ?? "";
  if (auth !== `Bearer ${config.nodeSecret}`) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  next();
});

app.get("/health", (_req, res) => res.json({ ok: true, node: config.nodeName }));

const uuidParam = (req: express.Request) => String(req.params.uuid ?? "");
const uuidRe = /^[a-zA-Z0-9-]{8,64}$/;

function validUuid(req: express.Request, res: express.Response): boolean {
  if (!uuidRe.test(uuidParam(req))) {
    res.status(400).json({ error: "invalid uuid" });
    return false;
  }
  return true;
}

// Provision (create-or-recreate) a server container from a full spec.
app.post("/v1/servers/:uuid/provision", async (req, res) => {
  if (!validUuid(req, res)) return;
  const body = req.body as Partial<ServerSpec>;
  const spec: ServerSpec = {
    uuid: uuidParam(req),
    name: String(body.name ?? uuidParam(req)),
    image: String(body.image ?? ""),
    startupCommand: String(body.startupCommand ?? ""),
    env: (body.env ?? {}) as Record<string, string>,
    memoryMb: Number(body.memoryMb ?? 1024),
    cpuPercent: Number(body.cpuPercent ?? 100),
    diskMb: Number(body.diskMb ?? 5120),
    ports: Array.isArray(body.ports) ? body.ports : [],
    crashRecovery: body.crashRecovery !== false,
  };
  if (!spec.image) return res.status(400).json({ error: "image is required" });
  try {
    saveSpec(config.dataDir, spec);
    const result = await provision(spec, config.dataDir);
    reporter.trackServer(spec);
    res.json(result);
  } catch (e) {
    console.error(`[agent] provision ${uuidParam(req)} failed:`, e);
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : "provision failed" });
  }
});

app.post("/v1/servers/:uuid/start", async (req, res) => {
  if (!validUuid(req, res)) return;
  try { res.json(await start(uuidParam(req))); }
  catch (e) { res.status(500).json({ ok: false, error: String(e) }); }
});

app.post("/v1/servers/:uuid/stop", async (req, res) => {
  if (!validUuid(req, res)) return;
  reporter.markExpectedStop(uuidParam(req));
  try { res.json(await stop(uuidParam(req))); }
  catch (e) { res.status(500).json({ ok: false, error: String(e) }); }
});

app.post("/v1/servers/:uuid/restart", async (req, res) => {
  if (!validUuid(req, res)) return;
  try { res.json(await restart(uuidParam(req))); }
  catch (e) { res.status(500).json({ ok: false, error: String(e) }); }
});

// reinstall = reprovision from the stored spec (fresh container, same config)
app.post("/v1/servers/:uuid/reinstall", async (req, res) => {
  if (!validUuid(req, res)) return;
  const uuid = uuidParam(req);
  const spec = loadSpec(config.dataDir, uuid);
  if (!spec) return res.status(404).json({ ok: false, error: "no spec stored for server" });
  reporter.markExpectedStop(uuid);
  try {
    await remove(uuid, config.dataDir);
    // keep spec file — remove() deletes the whole dir, so rewrite it
    saveSpec(config.dataDir, spec);
    const result = await provision(spec, config.dataDir);
    reporter.trackServer(spec);
    res.json(result);
  } catch (e) {
    console.error(`[agent] reinstall ${uuidParam(req)} failed:`, e);
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : "reinstall failed" });
  }
});

// Merge env vars into the stored spec, then recreate the container from it.
// Unlike /reinstall this keeps the server's data directory (world, plugins).
app.post("/v1/servers/:uuid/env", async (req, res) => {
  if (!validUuid(req, res)) return;
  const uuid = uuidParam(req);
  const { env, restart: shouldRestart } = req.body as { env?: Record<string, string>; restart?: boolean };
  const spec = loadSpec(config.dataDir, uuid);
  if (!spec) return res.status(404).json({ ok: false, error: "no spec stored for server" });
  if (!env || typeof env !== "object" || Array.isArray(env)) {
    return res.status(400).json({ ok: false, error: "env object required" });
  }
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z0-9_]{1,64}$/.test(k)) continue;
    spec.env[k] = String(v).slice(0, 1024);
  }
  saveSpec(config.dataDir, spec);
  reporter.markExpectedStop(uuid);
  try {
    if (shouldRestart === false) {
      res.json({ ok: true, applied: true, restart: false });
      return;
    }
    const result = await recreate(uuid, config.dataDir);
    reporter.trackServer(spec);
    res.json(result);
  } catch (e) {
    console.error(`[agent] env update ${uuid} failed:`, e);
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : "env update failed" });
  }
});

app.post("/v1/servers/:uuid/delete", async (req, res) => {
  if (!validUuid(req, res)) return;
  const uuid = uuidParam(req);
  reporter.markExpectedStop(uuid);
  try {
    await remove(uuid, config.dataDir);
    reporter.untrack(uuid);
    res.json({ ok: true });
  } catch (e) {
    console.error("[agent] request failed:", e);
    res.status(500).json({ ok: false, error: String(e) });
  }
});

app.post("/v1/servers/:uuid/resources", async (req, res) => {
  if (!validUuid(req, res)) return;
  const { memoryMb, cpuPercent } = req.body as { memoryMb?: number; cpuPercent?: number };
  try {
    await updateResources(uuidParam(req), { memoryMb, cpuPercent });
    const spec = loadSpec(config.dataDir, uuidParam(req));
    if (spec) {
      if (memoryMb) spec.memoryMb = memoryMb;
      if (cpuPercent) spec.cpuPercent = cpuPercent;
      saveSpec(config.dataDir, spec);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error("[agent] request failed:", e);
    res.status(500).json({ ok: false, error: String(e) });
  }
});

app.get("/v1/servers/:uuid/logs", async (req, res) => {
  if (!validUuid(req, res)) return;
  const lines = Math.min(Number(req.query.lines ?? 200), 2000);
  res.json({ logs: await logs(uuidParam(req), lines) });
});

app.get("/v1/servers/:uuid/files", (req, res) => {
  if (!validUuid(req, res)) return;
  const rel = String(req.query.path ?? "");
  const entries = listDir(config.dataDir, uuidParam(req), rel);
  if (!entries) return res.status(404).json({ error: "not a directory" });
  res.json({ path: rel, entries });
});

app.get("/v1/servers/:uuid/file", (req, res) => {
  if (!validUuid(req, res)) return;
  const rel = String(req.query.path ?? "");
  const file = readFile(config.dataDir, uuidParam(req), rel);
  if (!file) return res.status(404).json({ error: "not found" });
  if ("tooLarge" in file) return res.status(413).json({ error: "file too large", size: file.size });
  res.json(file);
});

app.put("/v1/servers/:uuid/file", (req, res) => {
  if (!validUuid(req, res)) return;
  const { path: rel, content, encoding } = req.body as { path?: string; content?: string; encoding?: string };
  if (!rel || typeof content !== "string") return res.status(400).json({ error: "path and content required" });
  const ok = writeFile(config.dataDir, uuidParam(req), rel, content, encoding);
  res.status(ok ? 200 : 403).json({ ok });
});

app.delete("/v1/servers/:uuid/file", (req, res) => {
  if (!validUuid(req, res)) return;
  const rel = String(req.query.path ?? "");
  res.json({ ok: deletePath(config.dataDir, uuidParam(req), rel) });
});

// Upload a zip (e.g. a Minecraft world) and extract it into a directory
// inside the server's data volume. Body = raw zip bytes; ?dir= target
// (default "world"), ?replace=0 to merge instead of wiping the folder.
app.post(
  "/v1/servers/:uuid/world",
  express.raw({ type: () => true, limit: "512mb" }),
  (req, res) => {
    if (!validUuid(req, res)) return;
    const zip = req.body as Buffer;
    if (!Buffer.isBuffer(zip) || zip.length === 0) {
      return res.status(400).json({ ok: false, error: "zip body required" });
    }
    const dir = String(req.query.dir ?? "world").replace(/^\/+|\/+$/g, "") || "world";
    if (!/^[a-zA-Z0-9_-]{1,64}(\/[a-zA-Z0-9_-]{1,64})*$/.test(dir)) {
      return res.status(400).json({ ok: false, error: "invalid dir" });
    }
    try {
      const result = extractZip(config.dataDir, uuidParam(req), dir, zip, {
        replace: req.query.replace !== "0",
      });
      res.json(result);
    } catch (e) {
      console.error(`[agent] world upload ${uuidParam(req)} failed:`, e);
      res.status(500).json({ ok: false, error: e instanceof Error ? e.message : "extract failed" });
    }
  },
);

app.get("/v1/servers/:uuid/snapshots", (req, res) => {
  if (!validUuid(req, res)) return;
  res.json({ snapshots: listSnapshots(config.dataDir, uuidParam(req)) });
});

app.post("/v1/servers/:uuid/snapshot", async (req, res) => {
  if (!validUuid(req, res)) return;
  const { name } = req.body as { name?: string };
  if (!name || typeof name !== "string") return res.status(400).json({ error: "name required" });
  try {
    res.json(await createSnapshot(config.dataDir, uuidParam(req), name));
  } catch (e) {
    console.error(`[agent] snapshot ${uuidParam(req)} failed:`, e);
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : "snapshot failed" });
  }
});

app.post("/v1/servers/:uuid/snapshot/restore", async (req, res) => {
  if (!validUuid(req, res)) return;
  const { name } = req.body as { name?: string };
  if (!name || typeof name !== "string") return res.status(400).json({ error: "name required" });
  try {
    res.json(await restoreSnapshot(config.dataDir, uuidParam(req), name));
  } catch (e) {
    console.error(`[agent] snapshot restore ${uuidParam(req)} failed:`, e);
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : "restore failed" });
  }
});

app.delete("/v1/servers/:uuid/snapshot", async (req, res) => {
  if (!validUuid(req, res)) return;
  const name = String(req.query.name ?? "");
  if (!name) return res.status(400).json({ error: "name required" });
  try {
    res.json(await deleteSnapshot(config.dataDir, uuidParam(req), name));
  } catch (e) {
    console.error(`[agent] snapshot delete ${uuidParam(req)} failed:`, e);
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : "delete failed" });
  }
});

// Self-update: pull latest from git, install deps, rebuild, then exit so the
// start script loop restarts the agent on the new version. Only works when the
// agent directory is a git checkout (see sync-github.bat / install docs).
// Export a server's whole data dir (spec.json + world + files) as a .tar.gz
// stream for cross-node transfers.
app.get("/v1/servers/:uuid/export", (req, res) => {
  if (!validUuid(req, res)) return;
  const dir = serverDir(config.dataDir, uuidParam(req));
  if (!existsSync(dir)) return res.status(404).json({ error: "server not found" });
  res.setHeader("Content-Type", "application/gzip");
  res.setHeader("Content-Disposition", `attachment; filename="${uuidParam(req)}.tar.gz"`);
  const tar = spawn("tar", ["-czf", "-", "-C", dir, "."], { stdio: ["ignore", "pipe", "pipe"] });
  tar.stdout.pipe(res);
  tar.stderr.on("data", (d) => console.error(`[agent] export ${uuidParam(req)}:`, String(d).slice(0, 300)));
  tar.on("error", (e) => {
    console.error(`[agent] export ${uuidParam(req)} failed:`, e.message);
    if (!res.headersSent) res.status(500).json({ error: "export failed" });
    else res.destroy();
  });
  tar.on("close", (code) => {
    if (code !== 0 && !res.headersSent) res.status(500).json({ error: `tar exited ${code}` });
    res.end();
  });
  req.on("close", () => tar.kill());
});

const execFileAsync = promisify(execFile);

// Import a .tar.gz produced by /export into this node's data dir, then
// re-provision the container from the bundled spec.json.
app.post("/v1/servers/:uuid/import", (req, res) => {
  if (!validUuid(req, res)) return;
  const uuid = uuidParam(req);
  const tmp = path.join(tmpdir(), `obs-import-${uuid}-${Date.now()}.tgz`);
  const ws = createWriteStream(tmp);
  req.pipe(ws);
  ws.on("error", (e) => {
    console.error(`[agent] import ${uuid} write failed:`, e.message);
    res.status(500).json({ ok: false, error: "import failed" });
  });
  ws.on("finish", () => {
    void (async () => {
      try {
        const dir = serverDir(config.dataDir, uuid);
        mkdirSync(dir, { recursive: true });
        await execFileAsync("tar", ["-xzf", tmp, "-C", dir, "--no-same-owner"], {
          timeout: 10 * 60_000,
          maxBuffer: 8 * 1024 * 1024,
        });
        rmSync(tmp, { force: true });
        const spec = loadSpec(config.dataDir, uuid);
        if (!spec) return res.json({ ok: true, provisioned: false, error: "no spec.json in archive" });
        const result = await provision(spec, config.dataDir);
        reporter.trackServer(spec);
        res.json({ ...result, ok: true, provisioned: true });
      } catch (e) {
        rmSync(tmp, { force: true });
        console.error(`[agent] import ${uuid} failed:`, e);
        res.status(500).json({ ok: false, error: e instanceof Error ? e.message : "import failed" });
      }
    })();
  });
});

app.post("/self-update", (_req, res) => {
  res.status(202).json({ ok: true, message: "update started — agent will restart when done" });
  void (async () => {
    const { execSync } = await import("node:child_process");
    const { existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = process.cwd();
    if (!existsSync(join(dir, ".git"))) {
      console.error("[self-update] not a git checkout — skipping");
      return;
    }
    try {
      console.log("[self-update] git pull...");
      execSync("git pull --ff-only", { cwd: dir, stdio: "inherit", timeout: 120_000 });
      console.log("[self-update] npm install...");
      execSync("npm install", { cwd: dir, stdio: "inherit", timeout: 600_000 });
      console.log("[self-update] npm run build...");
      execSync("npm run build", { cwd: dir, stdio: "inherit", timeout: 600_000 });
      console.log("[self-update] done — exiting for restart");
      setTimeout(() => process.exit(0), 1000);
    } catch (e) {
      console.error("[self-update] failed:", e);
    }
  })();
});

const server = config.tls
  ? https.createServer(
      { cert: readFileSync(config.tls.cert), key: readFileSync(config.tls.key) },
      app,
    )
  : app;

server.listen(config.port, "0.0.0.0", () => {
  console.log(`OutbackServers node agent listening on :${config.port} (${config.tls ? "https" : "http"})`);
  reporter.start();
});

process.on("SIGTERM", () => {
  reporter.stop();
  process.exit(0);
});
