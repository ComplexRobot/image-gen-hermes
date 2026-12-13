#!/usr/bin/env bash
set -euo pipefail

npx --yes playwright@1.65.0 install --with-deps chromium-headless-shell
mapfile -t found < <(find "$PLAYWRIGHT_BROWSERS_PATH" -type f -name chrome-headless-shell -perm -u+x)
if [ "${#found[@]}" -ne 1 ]; then
  echo "::error title=Chromium::expected one chrome-headless-shell binary, found ${#found[@]}: ${found[*]}"
  exit 1
fi
"${found[0]}" --version
echo "IMAGE_GEN_CHROMIUM=${found[0]}" >> "$GITHUB_ENV"
