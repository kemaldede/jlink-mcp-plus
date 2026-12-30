#!/bin/bash
# Starts the server on Linux, macOS or WSL. The chip is chosen at runtime with set_device.
D="$(cd "$(dirname "$0")" && pwd)"
if [ -z "$GDB_PATH" ]; then
  for G in arm-none-eabi-gdb gdb-multiarch; do command -v "$G" >/dev/null && { export GDB_PATH="$G"; break; }; done
fi
export JLINK_MCP_UNLOCK_FILE="${JLINK_MCP_UNLOCK_FILE:-$HOME/.jlink-mcp-unlock}"
if [ -z "$JLINK_MCP_UNLOCK_HINT" ]; then
  JLINK_MCP_UNLOCK_HINT="bash $D/unlock.sh 15"
  [ -n "$WSL_DISTRO_NAME" ] && JLINK_MCP_UNLOCK_HINT="wsl -d $WSL_DISTRO_NAME -e $D/unlock.sh 15"
  export JLINK_MCP_UNLOCK_HINT
fi
cd "$D" && exec node "$D/out/mcp/standalone.js"
