#!/bin/bash
set -eu
cd "$(dirname "$0")"
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0])<24?1:0)'; then
  echo "请在已配置 Node.js 24 及以上版本的终端中运行 bash start-egri.command"
  exit 1
fi
if ! command -v npm >/dev/null; then
  echo "未找到 npm，请安装 npm 并确认当前终端的 PATH。" >&2
  exit 1
fi
if ! git --version >/dev/null 2>&1; then
  echo "无法运行 Git，请先安装 Git 并确认 git --version 可用。" >&2
  exit 1
fi
# The local command builds the UI even when the shell defaults to production.
if [ ! -x node_modules/.bin/vite ] || [ ! -x node_modules/.bin/tsc ] || ! node -e '
  const { dependencies, devDependencies } = require("./package.json")
  const { existsSync } = require("node:fs")
  const missing = Object.keys({ ...dependencies, ...devDependencies })
    .some(name => !existsSync("node_modules/" + name + "/package.json"))
  process.exitCode = missing ? 1 : 0
'; then
  npm ci --include=dev --no-audit --no-fund
fi
exec npm run egri -- "$@"
