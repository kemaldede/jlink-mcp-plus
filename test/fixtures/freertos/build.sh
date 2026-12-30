#!/bin/bash
# Build the 18 test programs: FREERTOS=<FreeRTOS-Kernel folder> CC=arm-none-eabi-gcc ./build.sh <output folder>
set -e
cd "$(dirname "$0")"; OUT="${1:?give an output folder}"; K="${FREERTOS:?set FREERTOS to the FreeRTOS-Kernel folder}"; P="$K/portable/GCC/ARM_CM4F"
mkdir -p "$OUT"; OPT=(O2 O0 Os)
for v in 0 1 2; do for f in 0 1 2 3 4 5; do
  "${CC:-arm-none-eabi-gcc}" -mcpu=cortex-m4 -mthumb -mfloat-abi=hard -mfpu=fpv4-sp-d16 -${OPT[$v]} -ffreestanding -nostdlib -fno-common \
    -ffunction-sections -Wl,--gc-sections -Wl,--no-warn-rwx-segments -Wl,--build-id=none -DVARIANT=$v -DFAULT=$f -I. -I"$K/include" -I"$P" \
    -T link.ld main.c "$K"/{tasks,queue,list,timers}.c "$P/port.c" "$K/portable/MemMang/heap_4.c" -o "$OUT/v$v-f$f.elf"
done; done
