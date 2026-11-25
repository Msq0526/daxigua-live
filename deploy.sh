#!/usr/bin/env bash
# 生产环境一键部署入口（等价于 apps/server/scripts/deploy-linux.sh）
#
#   sudo bash deploy.sh --domain live.example.com,backup.example.com --email you@example.com
#
# 不带 --domain：先用 http://服务器IP:3000 跑起来，之后再补 HTTPS。
# 详细说明见 docs/部署指南.md
set -uo pipefail
exec bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/apps/server/scripts/deploy-linux.sh" "$@"
