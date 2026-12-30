#!/bin/bash
# Lets the J-Link server change the chip for some minutes. For a person only.
MIN="${1:-15}"; F="${JLINK_MCP_UNLOCK_FILE:-$HOME/.jlink-mcp-unlock}"
[[ "$MIN" =~ ^[0-9]+$ ]] && [ "$MIN" -ge 1 ] && [ "$MIN" -le 60 ] || { echo "Give a number of minutes from 1 to 60."; exit 1; }
[ -t 0 ] || { echo "This must be run by a person in a terminal window."; exit 1; }
echo "This allows the AI assistant to flash, erase and write the chip for $MIN minutes."
echo "If the board drives motors, disconnect motor power first."
read -r -p 'Type "yes" to allow it: ' A
[ "$A" = "yes" ] || { echo "Not allowed. Nothing changed."; exit 1; }
umask 077; echo $(( $(date +%s) + MIN * 60 )) > "$F"
echo "Allowed for $MIN minutes."
