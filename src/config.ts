import { resolve } from "node:path";

try {
  process.loadEnvFile();
} catch {
  // no .env file — rely on real environment variables
}

export interface AgentConfig {
  panelUrl: string;
  nodeSecret: string;
  nodeName: string;
  port: number;
  dataDir: string;
  heartbeatIntervalMs: number;
  metricsIntervalMs: number;
  tls?: { cert: string; key: string };
}

export function loadConfig(): AgentConfig {
  const panelUrl = process.env.PANEL_URL;
  const nodeSecret = process.env.NODE_SECRET;
  if (!panelUrl || !nodeSecret) {
    console.error("PANEL_URL and NODE_SECRET are required");
    process.exit(1);
  }
  return {
    panelUrl: panelUrl.replace(/\/$/, ""),
    nodeSecret,
    nodeName: process.env.NODE_NAME ?? "",
    port: Number(process.env.AGENT_PORT ?? 8080),
    dataDir: resolve(process.env.DATA_DIR ?? "/var/lib/outbackservers"),
    heartbeatIntervalMs: Number(process.env.HEARTBEAT_INTERVAL_MS ?? 30_000),
    metricsIntervalMs: Number(process.env.METRICS_INTERVAL_MS ?? 30_000),
    tls:
      process.env.TLS_CERT && process.env.TLS_KEY
        ? { cert: process.env.TLS_CERT, key: process.env.TLS_KEY }
        : undefined,
  };
}
