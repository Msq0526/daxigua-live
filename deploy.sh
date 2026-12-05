#!/usr/bin/env bash
# ============================================================
# 生产环境部署入口（两种方式二选一）
#
#   Docker（推荐，换机器最省事）：
#     bash deploy.sh docker --domain live.example.com,backup.example.com --email you@example.com
#     bash deploy.sh docker                       # 不带域名：纯 HTTP 先跑起来
#
#   裸机 systemd（Ubuntu 22.04 / 24.04，不用 Docker）：
#     bash deploy.sh --domain live.example.com,backup.example.com --email you@example.com
#     bash deploy.sh                               # 先用 http://服务器IP:3000 跑起来，之后再补 HTTPS
#
# 详细说明见 docs/部署指南.md
# ============================================================
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "${1:-}" = "docker" ]; then
  shift
  exec bash "$ROOT/apps/server/scripts/deploy-docker.sh" "$@"
fi
exec bash "$ROOT/apps/server/scripts/deploy-linux.sh" "$@"
