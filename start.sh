#!/usr/bin/env bash
cd "$(dirname "$0")"
while true; do
  if [ -f dist/index.js ]; then
    echo "Starting production agent…"
    npm start
  else
    echo "No build found — starting dev agent…"
    npm run dev
  fi
  echo "Agent stopped — restarting in 5s…"
  sleep 5
done
