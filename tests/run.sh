#!/bin/sh
# Runs the end-to-end tests in the Playwright container. The tests press paid
# buttons, so they get a harness of their own (port 5299) that is mock-only and
# has an empty state directory: it cannot reach a real account, whatever the
# harness you have open on 5199 is set to.
# Usage: tests/run.sh [direct|csp|content|cancel|harness|local]
set -eu
cd "$(dirname "$0")/.."
SHOTS="${SHOTS:-/var/tmp/mercek-shots}"
mkdir -p "$SHOTS"
STATE="$(mktemp -d -p /var/tmp mercek-test.XXXXXX)"
cleanup() {
  podman rm -f mercek-test >/dev/null 2>&1 || true
  rm -rf "$STATE"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
podman rm -f mercek-test >/dev/null 2>&1 || true
podman run -d --rm --init --name mercek-test \
  -p 127.0.0.1:5299:5299 -p 127.0.0.1:5298:5298 \
  -e MERCEK_HOST=0.0.0.0 -e PORT=5299 -e MERCEK_ORIGIN=http://127.0.0.1:5299 -e MERCEK_CDN_ORIGIN=http://127.0.0.1:5298 -e MERCEK_MOCK_ONLY=1 -e MERCEK_STATE=/state -e MERCEK_OPEN=0 \
  -v "$(pwd)":/workspace:z,ro -v mercek-node-modules:/workspace/node_modules:ro \
  -v "$STATE":/state:z -w /workspace \
  localhost/mercek-dev bun run dev/server.ts >/dev/null
i=0
until curl -s --max-time 2 -o /dev/null http://127.0.0.1:5299/; do
  i=$((i + 1))
  [ "$i" -gt 40 ] && { echo "test harness did not start" >&2; exit 1; }
  sleep 0.5
done
podman run --rm --init --network host --ipc host \
  -v "$(pwd)/tests":/work/tests:z,ro \
  -v mercek-pw-modules:/work/node_modules \
  -v "$SHOTS":/shots:z \
  -e SHOTS=/shots -e BASE=http://127.0.0.1:5299 -w /work \
  mcr.microsoft.com/playwright:v1.57.0-noble \
  sh -c '[ -d node_modules/playwright ] || npm install --no-save --silent playwright@1.57.0 >/dev/null 2>&1; case "$1" in cancel|harness|local) node "tests/$1.mjs" ;; *) node tests/e2e.mjs "$1" ;; esac' sh "${1:-direct}"
