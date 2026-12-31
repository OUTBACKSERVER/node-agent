# OutbackServers Node Agent

Runs on every Ubuntu hosting node. Receives authorized commands from the panel,
manages customer workloads as isolated Docker containers, samples metrics, and
reports heartbeats back to the panel.

## Endpoints (all require `Authorization: Bearer $NODE_SECRET`)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Liveness |
| POST | `/v1/servers/:uuid/provision` | Create/start container from spec |
| POST | `/v1/servers/:uuid/start` `/stop` `/restart` | Power actions |
| POST | `/v1/servers/:uuid/reinstall` | Recreate from stored spec (wipes server dir) |
| POST | `/v1/servers/:uuid/env` | Merge env vars into spec + recreate container, **keeping** server data |
| POST | `/v1/servers/:uuid/delete` | Remove container + files |
| POST | `/v1/servers/:uuid/resources` | Update RAM/CPU limits live |
| GET | `/v1/servers/:uuid/logs?lines=N` | Container logs |
| GET/PUT/DELETE | `/v1/servers/:uuid/files?path=` `/file` | File manager (confined to server dir) |

## Reporting (agent → panel)

- `POST {PANEL_URL}/api/agent/heartbeat` every 30s — host CPU/RAM/disk, Docker
  health, per-server running/exited state.
- `POST {PANEL_URL}/api/agent/metrics` every 30s — per-container CPU/RAM/network.

Both authenticate with the node secret (the `secret` field on the Node record in
the panel admin UI).

## Configuration (env)

```
PANEL_URL=https://panel.outbackservers.xyz
NODE_SECRET=...          # from admin → Nodes
NODE_NAME=eu-1
AGENT_PORT=8080
DATA_DIR=/var/lib/outbackservers
HEARTBEAT_INTERVAL_MS=30000
METRICS_INTERVAL_MS=30000
TLS_CERT=                # optional: enable HTTPS on the agent API
TLS_KEY=
```

## Security model

- All API calls require the per-node bearer secret (constant-time comparison is
  handled panel-side; keep the secret out of client-facing code).
- Containers run with `CapDrop: ALL`, `no-new-privileges`, memory/CPU limits,
  and no Docker socket mount — the agent is the only Docker client.
- Customer files live under `$DATA_DIR/servers/<uuid>` and are bind-mounted to
  `/server` in the container; the file API path-traversal is blocked.
- Crash recovery is agent-side (tracked in `reporter.ts`); Docker restart
  policy is `no` so the panel stays authoritative.

## Develop

```bash
npm install
npm run dev        # tsx watch
npm run build      # tsc → dist/
npm run typecheck
```

## Install on a node

```bash
sudo PANEL_URL=https://panel.outbackservers.xyz NODE_SECRET=<secret> bash install-node.sh
```
