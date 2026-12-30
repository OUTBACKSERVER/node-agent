import os from "node:os";
import { statfsSync } from "node:fs";
import Docker from "dockerode";

const docker = new Docker({ socketPath: "/var/run/docker.sock" });

export interface HostMetrics {
  cpuPercent: number;
  cpuCores: number;
  memPercent: number;
  memUsedMb: number;
  memTotalMb: number;
  diskPercent: number;
  diskUsedMb: number;
  diskTotalMb: number;
  loadAvg: number;
  dockerOk: boolean;
}

let prevCpu: { idle: number; total: number } | null = null;

function cpuTimes() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  return { idle, total };
}

export function hostMetrics(): HostMetrics {
  const now = cpuTimes();
  let cpuPercent = 0;
  if (prevCpu) {
    const dTotal = now.total - prevCpu.total;
    const dIdle = now.idle - prevCpu.idle;
    cpuPercent = dTotal > 0 ? Math.round((1 - dIdle / dTotal) * 1000) / 10 : 0;
  }
  prevCpu = now;

  const memTotalMb = Math.round(os.totalmem() / 1024 / 1024);
  const memUsedMb = Math.round((os.totalmem() - os.freemem()) / 1024 / 1024);
  const memPercent = memTotalMb > 0 ? Math.round((memUsedMb / memTotalMb) * 1000) / 10 : 0;

  let diskPercent = 0;
  let diskUsedMb = 0;
  let diskTotalMb = 0;
  try {
    const s = statfsSync("/");
    diskTotalMb = Math.round((s.blocks * s.bsize) / 1024 / 1024);
    const freeMb = Math.round((s.bavail * s.bsize) / 1024 / 1024);
    diskUsedMb = diskTotalMb - freeMb;
    diskPercent = diskTotalMb > 0 ? Math.round((diskUsedMb / diskTotalMb) * 1000) / 10 : 0;
  } catch {
    // ignore
  }

  const loadAvg = os.loadavg()[0] ?? 0;
  return { cpuPercent, cpuCores: os.cpus().length, memPercent, memUsedMb, memTotalMb, diskPercent, diskUsedMb, diskTotalMb, loadAvg, dockerOk: true };
}

export interface ContainerSample {
  name: string;
  cpuPercent: number;
  memoryMb: number;
  memoryPercent: number;
  netRxBytes: number;
  netTxBytes: number;
  state: string;
}

// docker stats is a streaming API; we take one-shot samples per container.
export async function containerStats(uuid: string): Promise<ContainerSample | null> {
  try {
    const container = docker.getContainer(`obs-${uuid}`);
    const stream = await container.stats({ stream: false });
    // dockerode returns a Buffer for non-stream; parse JSON
    const raw = Buffer.isBuffer(stream) ? JSON.parse(stream.toString("utf8")) : stream;
    const cpuDelta = raw.cpu_stats.cpu_usage.total_usage - raw.precpu_stats.cpu_usage.total_usage;
    const sysDelta = raw.cpu_stats.system_cpu_usage - raw.precpu_stats.system_cpu_usage;
    const onlineCpus = raw.cpu_stats.online_cpus ?? os.cpus().length;
    const cpuPercent = sysDelta > 0 && cpuDelta > 0 ? Math.round((cpuDelta / sysDelta) * onlineCpus * 1000) / 10 : 0;

    const memUsage = raw.memory_stats.usage ?? 0;
    const memLimit = raw.memory_stats.limit ?? 0;
    const memoryMb = Math.round(memUsage / 1024 / 1024);
    const memoryPercent = memLimit > 0 ? Math.round((memUsage / memLimit) * 1000) / 10 : 0;

    const net = raw.networks ? Object.values(raw.networks as Record<string, { rx_bytes: number; tx_bytes: number }>)[0] : undefined;

    return {
      name: `obs-${uuid}`,
      cpuPercent,
      memoryMb,
      memoryPercent,
      netRxBytes: net?.rx_bytes ?? 0,
      netTxBytes: net?.tx_bytes ?? 0,
      state: raw.memory_stats ? "running" : "unknown",
    };
  } catch {
    return null;
  }
}
