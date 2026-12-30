# The bug hunt

> Catch the bug on my board.

That sentence is enough. The bug hunt:

1. **reads the firmware** from the chip and follows the machine code to find queues, counters, and variables that an interrupt shares with other code;
2. **reports risky places at once**, before anything has failed;
3. **learns** for a few seconds how the healthy board behaves;
4. **watches** the board every 10 seconds, for up to 12 hours by default;
5. **saves the evidence and writes a report** when something breaks.

It only reads, and the CPU keeps running. `haltOnCapture` is an option that stops the CPU for a moment
to save its registers. Leave it off when a stop could be dangerous.

## What it catches

| Bug | In |
|---|---|
| A queue whose count no longer matches its indexes | any firmware |
| Processor faults, lockup, and a CPU that stopped | any firmware |
| Unexpected restarts | any firmware |
| A CPU that never leaves an interrupt, or interrupts that stop | any firmware |
| A main program that stops | bare metal |
| A full task stack, and the task whose memory it destroyed | FreeRTOS |
| Deadlocks, with each task, mutex and holder | FreeRTOS |
| A task that stops, or never gets the CPU | FreeRTOS |

## What a report looks like

A shortened example:

```text
Result
  Two tasks wait for each other forever (deadlock): sensor and control.

Evidence
  sensor waits for a mutex that control holds.
  control waits for a mutex that sensor holds.

Fix
  Take the two mutexes in the same order in every task.
```

The full report also has the samples, the code addresses, the stack use, a memory map and the saved RAM. An ELF file
is optional; it adds variable and function names.

## Limits

The bug hunt does not see wrong calculations, wrong settings, electrical problems, or an error that corrects itself
between two checks. Other real-time systems are watched like a program without tasks. "Nothing was caught" does not
prove that there is no bug.
