#!/usr/bin/env bash
# Local CI equivalent: typecheck, tests, server+web build, security/hardening check.
# Usage:
#   scripts/ci.sh                 # core verification only
#   scripts/ci.sh --with-docker   # also validates Compose files and builds the image
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

WITH_DOCKER=0
for arg in "$@"; do
  case "$arg" in
    --with-docker) WITH_DOCKER=1 ;;
    -h|--help)
      echo "Usage: scripts/ci.sh [--with-docker]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

echo "==> npm run typecheck"
npm run typecheck

echo "==> npm test"
npm test

echo "==> npm run build"
npm run build

echo "==> node scripts/security-check.mjs"
node scripts/security-check.mjs

if [ "$WITH_DOCKER" = "1" ]; then
  echo "==> docker compose config (local + prod)"
  docker compose config >/dev/null
  docker compose -f docker-compose.prod.yml config >/dev/null
  echo "==> docker build"
  docker build -t ainella:ci .
fi

echo "CI checks passed."
