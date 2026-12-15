#!/bin/bash
# Build (first time) and start the desktop recorder container.  Usage: bash desktop/start.sh
cd "$(dirname "$0")/.." || exit 1
docker compose -f docker-compose.desktop.yml up -d --build --force-recreate desktop
