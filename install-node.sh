#!/usr/bin/env bash
# OutbackServers Node Installer — Ubuntu 24.04 LTS
# Usage: sudo PANEL_URL=https://panel.outbackservers.xyz NODE_SECRET=<secret> bash install-node.sh
set -euo pipefail

PANEL_URL="${PANEL_URL:?Set PANEL_URL, e.g. https://panel.outbackservers.xyz}"
NODE_SECRET="${NODE_SECRET:?Set NODE_SECRET from the admin panel node record}"
NODE_NAME="${NODE_NAME:-$(hostname)}"
AGENT_PORT="${AGENT_PORT:-8080}"
DATA_DIR="/var/lib/outbackservers"
AGENT_DIR="/opt/outbackservers/node-agent"

echo "==> OutbackServers node installer"

# --- OS check ---
if [ ! -f /etc/os-release ]; then echo "Cannot detect OS"; exit 1; fi
. /etc/os-release
if [ "${ID:-}" != "ubuntu" ]; then echo "This installer targets Ubuntu (found: ${ID:-unknown})"; exit 1; fi

# --- Docker ---
if ! command -v docker >/dev/null 2>&1; then
  echo "==> Installing Docker"
  apt-get update
  apt-get install -y ca-certificates curl gnupg
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
else
  echo "==> Docker already installed: $(docker --version)"
fi

# Docker Desktop / rootless docker has no docker.service — only enable it
# when the unit actually exists.
if systemctl list-unit-files docker.service --no-legend 2>/dev/null | grep -q docker; then
  systemctl enable --now docker
elif ! docker info >/dev/null 2>&1; then
  echo "ERROR: docker.service missing and docker daemon not responding."
  exit 1
else
  echo "==> Docker daemon running without docker.service (Docker Desktop/rootless) — skipping enable"
fi

# --- Node.js 22 LTS ---
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 20 ]; then
  echo "==> Installing Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
echo "==> Node $(node -v), npm $(npm -v)"

# --- Agent files ---
# Bundle layout: either <script_dir>/node-agent/dist (installer next to the
# agent folder) or <script_dir>/dist (installer inside the agent repo).
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -d "$SCRIPT_DIR/node-agent/dist" ]; then
  AGENT_SRC="$SCRIPT_DIR/node-agent"
elif [ -d "$SCRIPT_DIR/dist" ]; then
  AGENT_SRC="$SCRIPT_DIR"
else
  AGENT_SRC=""
fi

echo "==> Installing agent to $AGENT_DIR"
mkdir -p "$AGENT_DIR" "$DATA_DIR/servers"
if [ -n "$AGENT_SRC" ]; then
  cp -r "$AGENT_SRC/dist" "$AGENT_DIR/"
  cp "$AGENT_SRC/package.json" "$AGENT_DIR/" 2>/dev/null || true
  cp "$AGENT_SRC/package-lock.json" "$AGENT_DIR/" 2>/dev/null || true
else
  echo "ERROR: node-agent/dist not found."
  echo "Build it first (npm install && npm run build) or copy the bundle here."
  exit 1
fi

# Runtime deps (dockerode, express) — devDeps not needed.
cd "$AGENT_DIR"
npm install --omit=dev

# --- Environment ---
cat > /etc/outbackservers-agent.env <<EOF
PANEL_URL=$PANEL_URL
NODE_SECRET=$NODE_SECRET
NODE_NAME=$NODE_NAME
AGENT_PORT=$AGENT_PORT
DATA_DIR=$DATA_DIR
HEARTBEAT_INTERVAL_MS=30000
METRICS_INTERVAL_MS=30000
EOF
chmod 600 /etc/outbackservers-agent.env

# --- systemd unit ---
# Requires=docker.service only exists for docker-ce installs; Docker Desktop
# and rootless docker have no such unit.
DOCKER_DEPS=""
if systemctl list-unit-files docker.service --no-legend 2>/dev/null | grep -q docker; then
  DOCKER_DEPS="After=network-online.target docker.service
Wants=network-online.target
Requires=docker.service"
else
  DOCKER_DEPS="After=network-online.target
Wants=network-online.target"
fi

cat > /etc/systemd/system/outbackservers-agent.service <<EOF
[Unit]
Description=OutbackServers Node Agent
$DOCKER_DEPS

[Service]
Type=simple
EnvironmentFile=/etc/outbackservers-agent.env
WorkingDirectory=$AGENT_DIR
ExecStart=/usr/bin/node $AGENT_DIR/dist/index.js
Restart=always
RestartSec=5
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now outbackservers-agent

# --- Firewall ---
if command -v ufw >/dev/null 2>&1; then
  ufw allow "$AGENT_PORT"/tcp comment "OutbackServers agent" || true
  ufw allow OpenSSH || true
fi

# Allow containers to reach each other / be reached on their allocations
# (adjust if you run a stricter policy)
iptables -C FORWARD -i docker0 -j ACCEPT 2>/dev/null || iptables -A FORWARD -i docker0 -j ACCEPT || true

echo "==> Done. Agent is running and heartbeating to $PANEL_URL"
systemctl status outbackservers-agent --no-pager | head -15
