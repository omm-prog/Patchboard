#!/usr/bin/env bash
set -euo pipefail

PLUGIN_NAME="patchboard"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_ROOT="${HOME}/.gemini/config/plugins"
TARGET_DIR="${TARGET_ROOT}/${PLUGIN_NAME}"
ACTION="install"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --uninstall) ACTION="uninstall"; shift ;;
    --copy) ACTION="copy"; shift ;;
    --workspace)
      shift
      if [[ $# -eq 0 ]]; then
        echo "Error: --workspace requires a path" >&2
        exit 1
      fi
      TARGET_ROOT="$1/.agents/plugins"
      TARGET_DIR="${TARGET_ROOT}/${PLUGIN_NAME}"
      shift
      ;;
    --help|-h)
      echo "Usage: ./install.sh [--copy] [--workspace <dir>] [--uninstall]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ "${ACTION}" == "uninstall" ]]; then
  if [[ -L "${TARGET_DIR}" || -d "${TARGET_DIR}" ]]; then
    rm -rf "${TARGET_DIR}"
    echo "Removed ${TARGET_DIR}"
  else
    echo "Not installed at ${TARGET_DIR}"
  fi
  exit 0
fi

command -v node >/dev/null 2>&1 || { echo "Error: node (>=20) is required." >&2; exit 1; }
command -v git >/dev/null 2>&1 || { echo "Error: git is required." >&2; exit 1; }

if [[ ! -f "${SCRIPT_DIR}/ui/dist/index.html" ]]; then
  echo "Error: ui/dist/index.html is missing. Run 'npm --prefix ui install && npm --prefix ui run build'." >&2
  exit 1
fi

mkdir -p "${TARGET_ROOT}"
if [[ -L "${TARGET_DIR}" || -d "${TARGET_DIR}" ]]; then
  rm -rf "${TARGET_DIR}"
fi

if [[ "${ACTION}" == "copy" ]]; then
  mkdir -p "${TARGET_DIR}"
  cp -R "${SCRIPT_DIR}/plugin.json" "${SCRIPT_DIR}/mcp_config.json" "${SCRIPT_DIR}/LICENSE" "${SCRIPT_DIR}/assets" "${SCRIPT_DIR}/server" "${SCRIPT_DIR}/skills" "${TARGET_DIR}/"
  mkdir -p "${TARGET_DIR}/ui/dist"
  cp "${SCRIPT_DIR}/ui/dist/index.html" "${TARGET_DIR}/ui/dist/index.html"
  echo "Copied Patchboard to ${TARGET_DIR}"
else
  ln -s "${SCRIPT_DIR}" "${TARGET_DIR}"
  echo "Linked Patchboard: ${TARGET_DIR} -> ${SCRIPT_DIR}"
fi

echo "Patchboard is ready. Open Customizations -> Plugins -> Patchboard in Antigravity, or launch it from the Auxiliary Pane '+' menu."
