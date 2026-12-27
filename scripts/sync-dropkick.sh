#!/usr/bin/env bash
set -euo pipefail

# Sync dropkick_wasm.wasm and dropkick.mjs from a local checkout of p-a/dropkick.
# Usage: scripts/sync-dropkick.sh [dropkick checkout]   (or set DROPKICK_DIR; default: ../kickassembler/native)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DROPKICK_DIR="${1:-${DROPKICK_DIR:-${SCRIPT_DIR}/../../kickassembler/native}}"
VENDOR_DIR="${SCRIPT_DIR}/../vendor"

(cd "$DROPKICK_DIR" && cargo build --locked --release --target wasm32-unknown-unknown -p dropkick-wasm)
# Record the exact source tree, including staged changes when developing both repos.
tree=$(git -C "$DROPKICK_DIR" write-tree)
if ! git -C "$DROPKICK_DIR" diff --quiet || [[ -n "$(git -C "$DROPKICK_DIR" ls-files --others --exclude-standard | head -1)" ]]; then
  echo "Stage native changes before syncing the pinned runtime." >&2
  exit 1
fi

WASM_SRC="${DROPKICK_DIR}/target/wasm32-unknown-unknown/release/dropkick_wasm.wasm"
MJS_SRC="${DROPKICK_DIR}/crates/dropkick-wasm/js/dropkick.mjs"

if [[ ! -f "${WASM_SRC}" ]]; then
  echo "Missing ${WASM_SRC}. Build it first with:" >&2
  echo "  cargo build --release --target wasm32-unknown-unknown -p dropkick-wasm" >&2
  exit 1
fi

if [[ ! -f "${MJS_SRC}" ]]; then
  echo "Missing ${MJS_SRC}." >&2
  exit 1
fi

mkdir -p "${VENDOR_DIR}"
cp "${WASM_SRC}" "${VENDOR_DIR}/dropkick_wasm.wasm"
cp "${MJS_SRC}" "${VENDOR_DIR}/dropkick.mjs"

printf '%s\n' "$tree" > "$VENDOR_DIR/SOURCE"
echo "Synced Dropkick WASM runtime to ${VENDOR_DIR}:"
ls -lh "${VENDOR_DIR}/dropkick_wasm.wasm" "${VENDOR_DIR}/dropkick.mjs"
