# jlink-mcp-plus

An MCP server that lets an AI assistant debug embedded devices through SEGGER J-Link probes.
You can describe a problem in one plain sentence, such as "catch the bug on my board", and the
assistant can look at the real chip instead of guessing.

This is a fork of [jlink-mcp](https://github.com/Klievan/jlink-mcp) by The Sprk Factory. It keeps
all of its tools and adds:

- **An automatic bug hunt.** It finds what to watch by itself, waits for the bug, and writes a report.
- **A read-only lock.** Tools that change the chip are refused until a person allows them, for a limited time.
- **Firmware backup, compare and range erase.**
- **Preflight checks.** The chip must answer before a debug session starts, and replies say whether the CPU is running or halted.

This is an independent community project. It is not made or supported by SEGGER.

## Installing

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

For other MCP clients, start from [`mcp-config.json`](mcp-config.json).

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

## Catching a bug that comes and goes

> Catch the bug on my board.

The bug hunt needs no addresses and no source code. It:

1. reads the firmware from the chip and follows the machine code to find queues, counters, and variables that an interrupt shares with other code;
2. reports risky places in the code at once, before anything has failed;
3. learns for a few seconds how the healthy board behaves;
4. checks the board every 10 seconds, for up to 12 hours by default;
5. saves the RAM when something breaks, and writes a report with the evidence, the likely cause and a suggested fix.

It only reads, and the CPU keeps running. `haltOnCapture` is an option that stops the CPU for a moment
to save its registers. Leave it off when a stop could be dangerous.

| It catches | In |
|---|---|
| A queue whose count no longer matches its indexes | any firmware |
| Processor faults, lockup, and a CPU that stopped | any firmware |
| Unexpected restarts | any firmware |
| A CPU that never leaves an interrupt, or interrupts that stop | any firmware |
| A main program that stops | bare metal |
| A full task stack, and the task whose memory it destroyed | FreeRTOS |
| Deadlocks, with each task, mutex and holder | FreeRTOS |
| A task that stops, or never gets the CPU | FreeRTOS |

FreeRTOS tasks are found from RAM alone. An ELF file is optional; it adds variable and function names to
the report. The report also compares the calculated stack need with the space that is available.

**It does not catch** wrong calculations, wrong settings, electrical problems, an error that corrects itself
between two checks, or two tasks that damage the same variable. Other real-time systems are watched like a
program without tasks. "Nothing was caught" does not prove that there is no bug.

## Safety

The server starts **read-only**. Flash, erase, memory writes and raw commands that write are refused until you allow
them. There are three ways:

- The assistant calls `unlock_changes`, and your client asks **you**. This needs a client that supports MCP elicitation.
- You run `./unlock.sh 15` in a terminal. It allows changes for 15 minutes. The server must be started with `run.sh`.
- You set `JLINK_MCP_WRITES=allow`. This turns the lock off for good.

The lock protects memory and flash. It does **not** prevent halting, resetting or stepping the CPU.

> **Disconnect motors, heaters and power stages before you debug a board that drives them.** A halted CPU no longer
> controls its outputs. This software comes without any warranty; see the [license](LICENSE).

## What was tested

| What | How |
|---|---|
| Parsers, safety lock, backup, flash, erase, bug hunt | about 500 automatic tests, with a simulated J-Link and chip |
| Bug hunt with FreeRTOS | 18 programs with real FreeRTOS V11.1 in QEMU: an alarm for all 15 with a bug, none for the 3 healthy ones. In one of them, whose stacks are not filled at the start, a stack overflow was reported as "interrupts stopped", with the overflow as the probable cause |
| Probe status, chip identity, reading memory, backup, live logs | also on one real Cortex-M4 board with a J-Link V9 |
| Flash, erase and the bug hunt on a real chip | **not yet** |

The original project tests its tools on an nRF52840-DK. Those hardware tests are still in `test/hil`, but they were
not run for this fork. The OpenOCD and Black Magic Probe backends and the VS Code extension come from the original
project and were not tested here. Reports from other boards and probes are welcome.

## Tools (58)

### Added in this fork

| Tool | Description |
|------|-------------|
| `bug_hunt_start` | Start the automatic bug hunt. Returns at once with the risky places found in the code |
| `bug_hunt_status` | Progress, or the finished report. Can wait until something is caught |
| `bug_hunt_stop` | End the hunt and write the report |
| `backup_firmware` | Save the whole flash to files. Reads it twice and compares |
| `verify_firmware` | Compare a firmware file with the chip, byte by byte |
| `erase_range` | Erase part of the flash |
| `unlock_changes` / `lock_changes` | Ask the user to allow changes, and lock again |
| `probe_status` | Probe model, firmware, licences, and the voltage measured on the board |
| `set_speed` | Set the debug connection speed |

### Workflow Tools (start here)

| Tool | Description |
|------|-------------|
| `start_debug_session` | **One-call setup.** Starts GDB server + connects RTT + returns boot log. |
| `snapshot` | Captures full device state: registers, fault status, stack dump, RTT output. |
| `diagnose_crash` | Auto-reads and decodes ARM Cortex-M fault registers (CFSR, HFSR, MMFAR, BFAR) with exception stack frame. |

### Device Setup

| Tool | Description |
|------|-------------|
| `list_devices` | Scan for connected probes and show the configured target |
| `set_device` | Change the target device at runtime — no restart needed |
| `set_serial_number` | Change the probe serial number at runtime (for multi-probe setups) |
| `get_config` | Current probe, target device, and GDB server state |

### Device Control

| Tool | Description |
|------|-------------|
| `device_info` | Probe type, target CPU, compact register summary |
| `halt` | Halt CPU |
| `resume` | Resume CPU |
| `reset` | Reset device. `halt` stops it at the reset vector; `strategy` picks a [J-Link reset type](https://kb.segger.com/J-Link_Reset_Strategies), or omit it and let J-Link choose |
| `step` | Single-step one instruction |

### Peripherals (CMSIS-SVD)

Set `jlinkMcp.svdPath` to your target's SVD — the same file Cortex-Debug takes
as `svdFile`. Vendors publish one per part.

| Tool | Description |
|------|-------------|
| `list_peripherals` | Every peripheral and base address on the chip |
| `read_peripheral` | Read a peripheral's registers and decode each one's bit fields by name |
| `decode_register` | Decode one register — read from the device, or interpret a value you already have |

### Memory & Registers

| Tool | Description |
|------|-------------|
| `read_memory` | Read memory at address (clean hex dump output) |
| `write_memory` | Write 32-bit value to address |
| `read_registers` | All CPU registers in compact format |
| `read_register` | Read specific register (PC, SP, R0-R12, etc.) |

### Flash

| Tool | Description |
|------|-------------|
| `flash` | Flash .hex/.bin/.elf firmware to device |
| `erase` | Erase entire flash |

### Breakpoints

| Tool | Description |
|------|-------------|
| `set_breakpoint` | Set hardware breakpoint at address |
| `clear_breakpoints` | Clear all breakpoints |

### GDB Server

| Tool | Description |
|------|-------------|
| `gdb_server_start` | Start probe's GDB server |
| `gdb_server_stop` | Stop GDB server + disconnect RTT |
| `gdb_server_status` | GDB server, RTT, and proxy status |

### Source-Level Debugging

Attach a real GDB client for symbol-aware work — backtraces, variable
inspection, and stepping by source line rather than by instruction.

| Tool | Description |
|------|-------------|
| `gdb_connect` | Attach a GDB client (auto-starts the server; optional ELF for symbols) |
| `gdb_load` | Load an ELF for debug symbols, optionally flashing it too |
| `gdb_backtrace` | Call stack, optionally with locals in each frame |
| `gdb_command` | Run any GDB command — `print sensor_state`, `info threads`, `break main` |
| `gdb_wait` | Wait for the target to stop (after a continue or a breakpoint) |
| `gdb_disconnect` | Detach the client, clearing breakpoints and debug hardware |

### RTT (Real-Time Transfer)

| Tool | Description |
|------|-------------|
| `rtt_connect` | Connect to RTT telnet port |
| `rtt_disconnect` | Disconnect from RTT |
| `rtt_read` | Read recent log lines (ANSI stripped, Zephyr format parsed) |
| `rtt_search` | **Filter logs** by level (`err`/`wrn`/`inf`/`dbg`), module, or regex |
| `rtt_send` | Send data to device via RTT down-channel |
| `rtt_clear` | Clear RTT buffer |

### Telnet Proxy (Trice / Pigweed)

| Tool | Description |
|------|-------------|
| `telnet_proxy_start` | Start TCP proxy that tees RTT for external detokenizers |
| `telnet_proxy_stop` | Stop proxy |
| `telnet_proxy_status` | Proxy connection status |
| `telnet_proxy_read` | Read raw proxy buffer |

### Advanced

| Tool | Description |
|------|-------------|
| `probe_command` | Execute raw probe commands |
| `get_config` | Current probe and server configuration |

## Environment Variables

### This fork

| Variable | Default | Description |
|----------|---------|-------------|
| `JLINK_MCP_WRITES` | locked | `allow` turns the read-only lock off for good |
| `JLINK_MCP_BACKUP_DIR` | `~/jlink-backups` | Folder for firmware backups and bug hunt reports |
| `JLINK_MCP_UNLOCK_FILE` | none (`run.sh` sets it) | File in which `unlock.sh` stores the time limit |
| `JLINK_MCP_UNLOCK_HINT` | none (`run.sh` sets it) | The unlock command that is shown to the user |
| `GDB_PATH` | `arm-none-eabi-gdb` | GDB for source-level debugging |

### J-Link

| Variable | Default | Description |
|----------|---------|-------------|
| `PROBE_TYPE` | `jlink` | Probe backend: `jlink`, `openocd`, `blackmagic` |
| `JLINK_DEVICE` | `Unspecified` | Target device (e.g., `nRF52840_XXAA`, `STM32F407VG`) |
| `JLINK_INSTALL_DIR` | Auto-detect | Path to SEGGER J-Link installation |
| `JLINK_INTERFACE` | `SWD` | Debug interface: `SWD` or `JTAG` |
| `JLINK_SPEED` | `4000` | Connection speed in kHz |
| `JLINK_SERIAL` | | J-Link serial number (multi-probe) |
| `JLINK_GDB_PORT` | `2331` | GDB server port |
| `JLINK_RTT_PORT` | `19021` | RTT telnet port |
| `JLINK_RTT_ADDR` | Auto | Address of the RTT control block (your `_SEGGER_RTT` symbol). J-Link finds this by scanning RAM but never reports it back — supplying it is what lets RTT survive a target reset |

### OpenOCD

| Variable | Default | Description |
|----------|---------|-------------|
| `OPENOCD_BINARY` | `openocd` | Path to openocd binary |
| `OPENOCD_INTERFACE` | `interface/stlink.cfg` | Interface config file |
| `OPENOCD_TARGET` | `target/stm32f4x.cfg` | Target config file |
| `OPENOCD_GDB_PORT` | `3333` | GDB server port |
| `OPENOCD_TELNET_PORT` | `4444` | Telnet command port |

### Black Magic Probe

| Variable | Default | Description |
|----------|---------|-------------|
| `BMP_GDB_PATH` | `arm-none-eabi-gdb` | Path to GDB binary |
| `BMP_SERIAL_PORT` | `/dev/ttyACM0` | BMP serial port |
| `BMP_TARGET_INDEX` | `1` | Target index after scan |

## Development

```bash
npm test    # builds and runs all tests that need no hardware; use Linux, macOS or WSL; use Linux, macOS or WSL; use Linux, macOS or WSL
```

The tests cannot reach a real probe. `npm run test:hil` can, and it changes the chip: use it only with a spare board.

The bug hunt is in `src/hunt`: `thumb.ts` follows the machine code, `analyze.ts` finds what to watch, `freertos.ts` reads
the tasks, `hunt.ts` watches, and `report.ts` writes the report. The lock is in `src/safety/policy.ts`. See
[CONTRIBUTING.md](CONTRIBUTING.md) for the rules on tests.

## License and credits

MIT, see [LICENSE](LICENSE). Based on [jlink-mcp](https://github.com/Klievan/jlink-mcp), copyright The Sprk Factory, and its
contributors. The test recordings in `test/fixtures/freertos` contain the FreeRTOS kernel, copyright Amazon.com, Inc., MIT license.
SEGGER and J-Link are trademarks of SEGGER Microcontroller GmbH.
