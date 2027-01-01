import Docker from "dockerode";
import AdmZip from "adm-zip";
import { mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync, statSync, rmSync } from "node:fs";
import path from "node:path";

export interface ServerSpec {
  uuid: string;
  name: string;
  image: string;
  startupCommand: string;
  env: Record<string, string>;
  memoryMb: number;
  cpuPercent: number; // percent of one core, 100 = 1 core
  diskMb: number;
  ports: { container: number; host?: number }[];
  crashRecovery?: boolean;
}

// dockerode auto-detects: /var/run/docker.sock on Linux, //./pipe/docker_engine on Windows Docker Desktop, or $DOCKER_HOST.
const docker = new Docker();

function containerName(uuid: string) {
  return `obs-${uuid}`;
}

function specPath(dataDir: string, uuid: string) {
  return path.join(dataDir, "servers", uuid, "spec.json");
}

export function saveSpec(dataDir: string, spec: ServerSpec) {
  const dir = path.dirname(specPath(dataDir, spec.uuid));
  mkdirSync(dir, { recursive: true });
  writeFileSync(specPath(dataDir, spec.uuid), JSON.stringify(spec, null, 2));
}

export function loadSpec(dataDir: string, uuid: string): ServerSpec | null {
  const p = specPath(dataDir, uuid);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as ServerSpec;
  } catch {
    return null;
  }
}

export function serverDir(dataDir: string, uuid: string) {
  return path.join(dataDir, "servers", uuid);
}

function nanoCpus(cpuPercent: number) {
  // docker expects CPU quota in 1e-9 units; 100% of one core = 1e9
  return Math.round((cpuPercent / 100) * 1e9);
}

export async function provision(spec: ServerSpec, dataDir: string) {
  const name = containerName(spec.uuid);
  const workdir = serverDir(dataDir, spec.uuid);
  mkdirSync(workdir, { recursive: true });

  const existing = docker.getContainer(name);
  try {
    const info = await existing.inspect();
    if (info.State.Running) return { ok: true, alreadyRunning: true };
    await existing.remove({ force: true });
  } catch {
    // not found — create fresh
  }

  // Ensure the image exists locally — dockerode does not auto-pull.
  try {
    await docker.getImage(spec.image).inspect();
  } catch {
    console.log(`[agent] pulling image ${spec.image}…`);
    await new Promise<void>((resolve, reject) => {
      docker.pull(spec.image, (err: Error | null, stream?: NodeJS.ReadableStream) => {
        if (err || !stream) return reject(err ?? new Error("pull failed"));
        let lastStatus = "";
        docker.modem.followProgress(
          stream,
          (err2: Error | null) => (err2 ? reject(err2) : resolve()),
          (event: { status?: string; progressDetail?: { current?: number; total?: number } }) => {
            const status = event.status ?? "";
            if (status && status !== lastStatus) {
              lastStatus = status;
              console.log(`[agent] pull: ${status}`);
            }
          },
        );
      });
    });
    console.log(`[agent] pulled ${spec.image}`);
  }

  // itzg/minecraft-server manages its own entrypoint, uses /data, and sizes heap from MEMORY.
  const isItzgMc = spec.image.startsWith("itzg/minecraft-server");
  const mountPath = isItzgMc ? "/data" : "/server";
  const workdirInternal = isItzgMc ? "/data" : "/server";

  const env = Object.entries(spec.env).map(([k, v]) => `${k}=${v}`);
  env.push(`MEMORY=${isItzgMc ? `${spec.memoryMb}M` : Math.floor(spec.memoryMb / 2)}`);

  // Docker on Windows requires absolute paths with forward slashes in bind specs.
  const binds = [`${workdir.replace(/\\/g, "/")}:${mountPath}`];
  const exposedPorts: Record<string, object> = {};
  const portBindings: Record<string, { HostPort: string }[]> = {};
  for (const p of spec.ports) {
    exposedPorts[`${p.container}/tcp`] = {};
    portBindings[`${p.container}/tcp`] = [{ HostPort: String(p.host ?? p.container) }];
  }

  const cmd = spec.startupCommand && !isItzgMc
    ? ["sh", "-c", `cd ${workdirInternal} && ${spec.startupCommand}`]
    : undefined;

  // Images like itzg/minecraft-server drop privileges internally via setuid —
  // they need SETUID/SETGID and cannot run under no-new-privileges.
  const needsSetuid = spec.image.startsWith("itzg/") || spec.env.OBS_PRIVILEGED === "1";
  const extraCaps = spec.image.startsWith("itzg/minecraft-server")
    ? ["SETUID", "SETGID", "CHOWN", "DAC_OVERRIDE", "FOWNER"]
    : needsSetuid ? ["SETUID", "SETGID"] : [];

  const container = await docker.createContainer({
    name,
    Image: spec.image,
    Cmd: cmd,
    Env: env,
    WorkingDir: workdirInternal,
    ExposedPorts: exposedPorts,
    HostConfig: {
      Binds: binds,
      PortBindings: portBindings,
      // Give the JVM headroom above the heap size — Xmx equal to the cgroup limit fails.
      Memory: isItzgMc ? Math.round(spec.memoryMb * 1024 * 1024 * 1.25) : spec.memoryMb * 1024 * 1024,
      NanoCpus: nanoCpus(spec.cpuPercent),
      RestartPolicy: { Name: "no" }, // crash recovery handled by agent, not docker
      SecurityOpt: needsSetuid ? [] : ["no-new-privileges:true"],
      CapDrop: ["ALL"],
      CapAdd: extraCaps,
      ReadonlyRootfs: false,
    },
  });

  await container.start();
  return { ok: true, alreadyRunning: false };
}

async function getContainer(uuid: string) {
  return docker.getContainer(containerName(uuid));
}

export async function start(uuid: string) {
  const c = await getContainer(uuid);
  const info = await c.inspect();
  if (info.State.Running) return { ok: true };
  await c.start();
  return { ok: true };
}

export async function stop(uuid: string) {
  const c = await getContainer(uuid);
  const info = await c.inspect();
  if (!info.State.Running) return { ok: true };
  await c.stop({ t: 10 });
  return { ok: true };
}

export async function restart(uuid: string) {
  const c = await getContainer(uuid);
  await c.restart({ t: 10 });
  return { ok: true };
}

export async function remove(uuid: string, dataDir: string) {
  try {
    const c = await getContainer(uuid);
    await c.remove({ force: true, v: true });
  } catch {
    // already gone
  }
  rmSync(serverDir(dataDir, uuid), { recursive: true, force: true });
  return { ok: true };
}

// Recreate the container from the stored spec while keeping the server's
// data directory (world, plugins, mods, configs) intact. Used for software
// changes where `reinstall` would wipe everything.
export async function recreate(uuid: string, dataDir: string) {
  const spec = loadSpec(dataDir, uuid);
  if (!spec) throw new Error("no spec stored for server");
  try {
    const c = await getContainer(uuid);
    const info = await c.inspect();
    if (info.State.Running) await c.stop({ t: 30 });
    await c.remove({ force: true });
  } catch {
    // container already gone — provision will create it fresh
  }
  return provision(spec, dataDir);
}

export async function updateResources(uuid: string, spec: Partial<Pick<ServerSpec, "memoryMb" | "cpuPercent">>) {
  const c = await getContainer(uuid);
  await c.update({
    Memory: spec.memoryMb ? spec.memoryMb * 1024 * 1024 : undefined,
    NanoCpus: spec.cpuPercent ? nanoCpus(spec.cpuPercent) : undefined,
  });
  return { ok: true };
}

export async function containerStatus(uuid: string): Promise<"running" | "exited" | "missing" | "other"> {
  try {
    const info = await (await getContainer(uuid)).inspect();
    if (info.State.Running) return "running";
    return info.State.Status === "exited" ? "exited" : "other";
  } catch {
    return "missing";
  }
}

export async function logs(uuid: string, tail = 200): Promise<string[]> {
  try {
    const c = await getContainer(uuid);
    const stream = await c.logs({ stdout: true, stderr: true, tail, timestamps: false });
    return stream.toString("utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

// ---- file manager (paths are confined to the server's /server volume) ----

export function safePath(dataDir: string, uuid: string, rel: string): string | null {
  const root = serverDir(dataDir, uuid);
  const resolved = path.resolve(root, rel.replace(/^\/+/, ""));
  if (!resolved.startsWith(root + path.sep) && resolved !== root) return null;
  return resolved;
}

export function listDir(dataDir: string, uuid: string, rel: string) {
  const p = safePath(dataDir, uuid, rel);
  if (!p || !existsSync(p) || !statSync(p).isDirectory()) return null;
  return readdirSync(p).map((name) => {
    const fp = path.join(p, name);
    const st = statSync(fp);
    return { name, type: st.isDirectory() ? "dir" : "file", size: st.size, mtime: st.mtimeMs };
  });
}

export function readFile(dataDir: string, uuid: string, rel: string, maxBytes = 2 * 1024 * 1024) {
  const p = safePath(dataDir, uuid, rel);
  if (!p || !existsSync(p) || !statSync(p).isFile()) return null;
  const st = statSync(p);
  if (st.size > maxBytes) return { tooLarge: true, size: st.size };
  return { content: readFileSync(p, "utf8"), size: st.size, mtime: st.mtimeMs };
}

export function writeFile(dataDir: string, uuid: string, rel: string, content: string, encoding?: string) {
  const p = safePath(dataDir, uuid, rel);
  if (!p) return false;
  const dir = path.dirname(p);
  mkdirSync(dir, { recursive: true });
  if (encoding === "base64") {
    writeFileSync(p, Buffer.from(content, "base64"));
  } else {
    writeFileSync(p, content);
  }
  return true;
}

export function deletePath(dataDir: string, uuid: string, rel: string) {
  const p = safePath(dataDir, uuid, rel);
  if (!p || p === serverDir(dataDir, uuid)) return false;
  rmSync(p, { recursive: true, force: true });
  return true;
}

// ---- world/folder zip upload ----

export function extractZip(dataDir: string, uuid: string, dir: string, zip: Buffer, opts: { replace?: boolean } = {}) {
  const target = safePath(dataDir, uuid, dir);
  if (!target) throw new Error("invalid target directory");
  const archive = new AdmZip(zip);
  const entries = archive.getEntries().filter((e) => !e.isDirectory);
  if (entries.length === 0) throw new Error("zip contains no files");
  if (entries.length > 200_000) throw new Error("zip has too many files");

  // If every file shares the same top-level folder (e.g. "world/level.dat"),
  // strip it so the contents land directly in the target dir.
  const firstSeg = (n: string) => n.split("/")[0];
  const names = entries.map((e) => e.entryName.replace(/\\/g, "/").replace(/^\/+/, ""));
  const root = firstSeg(names[0]);
  const stripRoot = names.every((n) => n.startsWith(root + "/")) && names.every((n) => n.split("/").length > 1);
  const prefix = stripRoot ? root + "/" : "";

  if (opts.replace !== false) rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });

  let files = 0;
  let bytes = 0;
  for (let i = 0; i < entries.length; i++) {
    const rel = names[i].slice(prefix.length);
    if (!rel || rel.split("/").includes("..")) continue;
    const dest = path.join(target, rel);
    if (!dest.startsWith(target + path.sep)) continue;
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, entries[i].getData());
    files++;
    bytes += entries[i].header.size;
  }
  return { ok: true, dir, files, bytes };
}
