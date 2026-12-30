# Safety

The server starts **read-only**. Flash, erase, memory writes and raw commands that write are refused until you allow
them. There are three ways:

- The assistant calls `unlock_changes`, and your client asks **you**. This needs a client that supports MCP elicitation.
- You run `./unlock.sh 15` in a terminal. It allows changes for 15 minutes. The server must be started with `run.sh`.
- You set `JLINK_MCP_WRITES=allow`. This turns the lock off for good.

The lock protects memory and flash. It does **not** prevent halting, resetting or stepping the CPU.

> **Disconnect motors, heaters and power stages before you debug a board that drives them.** A halted CPU no longer
> controls its outputs. This software comes without any warranty; see the [license](../LICENSE).
