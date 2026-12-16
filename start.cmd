@echo off
rem VGC Coach: starts the local server and opens http://127.0.0.1:8777/
cd /d "%~dp0"
set NODE_OPTIONS=--use-system-ca
if not exist vendor\pokemon-showdown\dist\sim\index.js (
  echo Building the Pokemon Showdown simulator, first run only...
  pushd vendor\pokemon-showdown
  call npm.cmd install --omit=optional
  node build
  popd
)
if not exist data\meta.json (
  python scripts\collect.py
  python scripts\build_meta.py
)
rem take the changes made on GitHub (meta updates, edits from the phone) before starting
if exist .git git pull --rebase --autostash -q origin main
start "" http://127.0.0.1:8777/
node engine\server.js
