# jlink-mcp-plus

jlink-mcp-plus connects AI assistants to embedded hardware through SEGGER J-Link debug probes.

With it, an assistant such as Claude Code can look inside a running microcontroller: read its memory and registers,
follow its logs, explain a crash, or watch it for hours until a rare bug appears. You describe what you want in plain
language, and the assistant chooses the right tools.

> *"Catch the bug on my board."*

## What is an MCP server?

The [Model Context Protocol](https://modelcontextprotocol.io) (MCP) is an open standard that gives AI assistants access
to tools. Without tools, an assistant can only read your code and guess what the chip is doing. With jlink-mcp-plus, it
can ask the chip.

```text
You  <->  AI assistant  <->  jlink-mcp-plus  <->  J-Link  <->  Your board
```

## What it can do

- **Bug hunt.** Watches a running board, notices when something breaks, and writes a report with the evidence, the likely
  cause and a suggested fix. It needs no source code and no addresses.
- **FreeRTOS support.** Finds the tasks by itself, and detects stack overflows, deadlocks, and tasks that stop or never run.
- **Crash diagnosis.** Reads and decodes the processor's fault registers and the stack.
- **Source-level debugging.** Backtraces, variables, breakpoints and stepping through GDB.
- **Live logs.** Reads and filters SEGGER RTT output while the firmware runs.
- **Peripheral registers.** Shows them with their field names from the chip's SVD file.
- **Firmware tools.** Backs up the flash, compares it with a file, and programs or erases it when you allow that.

## What you can ask

| Question | What the assistant does |
|---|---|
| "Check my J-Link setup." | Checks the software, the probe and the connection |
| "Why did my firmware crash?" | Decodes the fault and explains it |
| "Catch the bug on my board." | Watches the board and writes a report |
| "Show me the errors in the log." | Reads and filters the live log |
| "Is my UART configured correctly?" | Reads the registers and explains each field |
| "Back up this chip." | Saves the flash and checks the copy |

## Safe by default

The server starts read-only. Flash, erase and memory writes are refused until you allow them. The assistant can still
halt or reset the CPU, so disconnect motors, heaters and power stages before you debug a board that drives them.
[More about safety](docs/safety.md)

## Works with

- **Chips:** ARM Cortex-M, from any manufacturer that J-Link supports
- **Firmware:** bare metal and FreeRTOS
- **Assistants:** Claude Code and other MCP clients
- **Systems:** Linux, macOS, Windows and WSL

## Getting started

You need the [SEGGER J-Link software](https://www.segger.com/downloads/jlink/) and Node.js 22 or later.
On Linux, macOS or WSL:

```bash
git clone https://github.com/kemaldede/jlink-mcp-plus.git
cd jlink-mcp-plus
npm ci
npm run build
claude mcp add jlink -s user -- "$PWD/run.sh"
```

Then open a new session and ask: **"Check my J-Link setup."** For Windows and other assistants, see the
[installation guide](docs/installation.md).

## Documentation

- [Installation](docs/installation.md)
- [The bug hunt](docs/bug-hunt.md)
- [Safety](docs/safety.md)
- [Tools and settings](docs/reference.md)
- [Contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE). jlink-mcp-plus is a fork of [jlink-mcp](https://github.com/Klievan/jlink-mcp) by The Sprk Factory. It is an
independent project, not made or supported by SEGGER. SEGGER and J-Link are trademarks of SEGGER Microcontroller GmbH.
