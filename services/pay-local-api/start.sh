#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node，请先安装 Node.js 18.17 或更高版本。" >&2
  exit 1
fi

if [ ! -f .env ]; then
  echo "缺少 .env 文件，请先执行：" >&2
  echo "  cp .env.example .env" >&2
  echo "然后填写商户号、商户密钥、通道编码和回调地址。" >&2
  exit 1
fi

exec node src/server.js
