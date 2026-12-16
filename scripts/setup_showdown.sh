#!/usr/bin/env bash
# Pokémon Showdown at the version the app was built and tested with (same as vendor/ on the PC).
set -euo pipefail
SHA=$(cat scripts/showdown_version.txt)
if [ ! -f vendor/pokemon-showdown/dist/sim/index.js ]; then
  mkdir -p vendor/pokemon-showdown && cd vendor/pokemon-showdown
  git init -q && git remote add origin https://github.com/smogon/pokemon-showdown
  git fetch -q --depth 1 origin "$SHA" && git checkout -q FETCH_HEAD
  npm install --omit=optional --no-audit --no-fund
  node build
fi
