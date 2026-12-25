#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if ! command -v zip >/dev/null 2>&1; then
  echo "未找到 zip 命令，请先安装 zip。" >&2
  exit 1
fi

VERSION="$(node -p "require('./manifest.json').version")"
NAME="$(node -p "require('./manifest.json').name")"
OUT_DIR="$ROOT_DIR/dist"
OUT_FILE="$OUT_DIR/${NAME}-v${VERSION}.zip"

mkdir -p "$OUT_DIR"
rm -f "$OUT_FILE"

zip -r -q -X "$OUT_FILE" \
  manifest.json \
  background.js \
  app.html \
  popup.html \
  icons \
  src \
  -x "*.DS_Store" -x "__MACOSX/*"

echo "已生成：$OUT_FILE"
unzip -l "$OUT_FILE"
