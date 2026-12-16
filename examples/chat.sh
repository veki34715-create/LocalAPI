#!/bin/sh
set -eu
: "${LOCALAPI_API_KEY:?Set LOCALAPI_API_KEY to the local gateway key}"
case "${1-}" in
  "") stream=false ;;
  --stream) stream=true ;;
  *) printf 'Usage: %s [--stream]\n' "$0" >&2; exit 64 ;;
esac
model=${LOCALAPI_MODEL:-local-chat}
case "$model" in
  ''|*[!A-Za-z0-9._-]*) printf 'Use a configured LocalAPI alias.\n' >&2; exit 64 ;;
esac
printf 'Authorization: Bearer %s\n' "$LOCALAPI_API_KEY" |
  curl -fsS -N "${LOCALAPI_BASE_URL:-http://127.0.0.1:8787/v1}/chat/completions" \
    -H @- -H 'Content-Type: application/json' \
    --data "{\"model\":\"$model\",\"messages\":[{\"role\":\"user\",\"content\":\"Say hello.\"}],\"stream\":$stream}"
