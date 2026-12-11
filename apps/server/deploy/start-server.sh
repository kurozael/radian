#!/bin/sh
# {{TITLE}} dedicated server, {{TARGET}} build {{VERSION}}.
# Arguments pass through to the server (./start-server.sh --help lists them); every option also has a VAST_*
# environment variable. Node runtime overrides: VAST_NODE (node binary, default node on PATH), VAST_HEAP_MB (V8
# old-space limit, default 4096), VAST_SEMI_SPACE_MB (young-generation semi-space, default 32) and NODE_OPTIONS.
#
# Sign-in: players are verified against the account backend (VAST_AUTH_ISSUER, default {{AUTH_ISSUER}}); with
# NODE_ENV=production the server refuses to start without one. VAST_AUTH_KEY (the backend's GAME_SERVER_KEY) is a
# secret: put it in an environment file - VAST_ENV_FILE, else server.env next to this script, mode 600 - or in the
# service/container environment, never on the command line. VAST_AUTH=dev skips sign-in for local testing.
#
# exec hands the process over to node, so SIGTERM/SIGINT from systemd, Docker or Ctrl+C reach the server directly.
set -eu
cd "$(dirname "$0")"

# "." looks a bare file name up on PATH, so make relative names explicit.
env_file="${VAST_ENV_FILE:-server.env}"
case "$env_file" in
  /*) ;;
  *) env_file="./$env_file" ;;
esac
if [ -f "$env_file" ]; then
  set -a
  . "$env_file"
  set +a
fi

export VAST_AUTH_ISSUER="${VAST_AUTH_ISSUER:-{{AUTH_ISSUER}}}"
# A published server is a production server: without this a hand-run or container start with the issuer cleared came
# up in dev mode, where anyone joins as anyone. NODE_ENV=development in the environment still overrides it.
export NODE_ENV="${NODE_ENV:-production}"

exec "${VAST_NODE:-node}" \
  --max-old-space-size="${VAST_HEAP_MB:-4096}" \
  --max-semi-space-size="${VAST_SEMI_SPACE_MB:-32}" \
  --enable-source-maps \
  main.js "$@"
