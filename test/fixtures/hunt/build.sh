#!/bin/bash
# Rebuild the test programs: CC=arm-none-eabi-gcc ./build.sh
cd "$(dirname "$0")"
for o in O0 O1 O2 Os; do
  ${CC:-arm-none-eabi-gcc} -mcpu=cortex-m4 -mthumb -$o -ffreestanding -nostdlib -fno-common -Wl,--no-warn-rwx-segments -Wl,--build-id=none -T queues.ld queues.c -o queues-$o.elf
done
${CC:-arm-none-eabi-gcc} -mcpu=cortex-m0 -mthumb -Os -DM0 -ffreestanding -nostdlib -fno-common -fno-builtin -Wl,--no-warn-rwx-segments -Wl,--build-id=none -T queues.ld queues.c -lgcc -o queues-m0.elf
