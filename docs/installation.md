# Installation

You need:

- the [SEGGER J-Link software](https://www.segger.com/downloads/jlink/),
- a J-Link connected to an ARM Cortex-M chip,
- Node.js 22 or later,
- `arm-none-eabi-gdb` or `gdb-multiarch`, only for source-level debugging.

Build the server:

```bash
git clone https://github.com/kemaldede/jlink-mcp-plus.git
cd jlink-mcp-plus
npm ci
npm run build
```

Then add it to your assistant. For Claude Code on Linux, macOS or WSL:

```bash
claude mcp add jlink -s user -- /full/path/to/jlink-mcp-plus/run.sh
```

For Claude Code on Windows without WSL:

```bash
claude mcp add jlink -s user -- node C:\full\path\to\jlink-mcp-plus\out\mcp\standalone.js
```

For other MCP clients, start from [`mcp-config.json`](../mcp-config.json).

To teach Claude Code how to use the tools well, copy `skills/embedded-debugging` to `~/.claude/skills/`.

Open a new session and ask: **"Check my J-Link setup."** The reply says what is missing. You don't need
to know the exact part number: the assistant can search J-Link's own list of chips.

<details>
<summary>Windows on ARM, or an older J-Link that Windows does not support</summary>

Run the server in WSL and hand the probe over with [usbipd-win](https://github.com/dorssel/usbipd-win):

```powershell
usbipd list
usbipd bind --busid <BUSID>          # once, as administrator
usbipd attach --wsl --busid <BUSID>  # again after each unplug or restart
```

Install SEGGER's Linux software in WSL, then use `wsl.exe -e /path/in/wsl/jlink-mcp-plus/run.sh` as the command.
File paths that you give to the tools must then be WSL paths.
</details>
