#!/usr/bin/env bash
set -euo pipefail

project_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
dist_root="$project_root/dist"
manifest="$project_root/.openai/hosting.json"

if [[ ! -f "$manifest" ]]; then
  manifest="$project_root/.openai/hosting.example.json"
  echo "Using the example Sites manifest for a local build."
fi

rm -rf -- "$dist_root"
mkdir -p "$dist_root/server" "$dist_root/.openai"
{
  cat "$project_root/worker/doorbell.js" \
    "$project_root/worker/telegram-ingress.js" \
    "$project_root/worker/telegram-peer.js"
  sed '/^import .* from "\.\//d' "$project_root/worker/index.js"
} > "$dist_root/server/index.js"
cp "$manifest" "$dist_root/.openai/hosting.json"
cp -R "$project_root/drizzle" "$dist_root/drizzle"

echo "Built $dist_root"
