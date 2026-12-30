# FreeRTOS recordings

`ram/v<variant>-f<fault>.gz` holds the machine code of one program and 24 pictures of its RAM, recorded in QEMU while it
ran. The programs are `main.c` with FreeRTOS V11.1.0 (MIT license, see `FreeRTOS-LICENSE.md`).

| Variant | Build | Fault | What happens after 2 s |
|---|---|---|---|
| 0 | -O2 | 0 | nothing, the program is healthy |
| 1 | -O0, long list items, 8-character names | 1 | two tasks take two mutexes in opposite order |
| 2 | -Os, list integrity words, stacks not filled | 2 | a signal is no longer given |
| | | 3 | one task needs more and more stack |
| | | 4 | `configASSERT` fails |
| | | 5 | one task keeps the CPU |

To build and record again, with `qemu-system-arm` and an ARM GCC installed:

```bash
FREERTOS=/path/to/FreeRTOS-Kernel CC=arm-none-eabi-gcc ./build.sh /tmp/rtos
python3 record.py /tmp/rtos ram
```

Record on a PC that is not busy. Otherwise the simulated clock falls behind, and the fault comes too late.
