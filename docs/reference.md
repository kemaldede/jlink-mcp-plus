# Tools and settings

## Tools (58)

### Bug hunt, backup and safety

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

### Server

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
