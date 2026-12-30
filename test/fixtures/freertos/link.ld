MEMORY { FLASH (rx) : ORIGIN = 0x00000000, LENGTH = 64K  RAM (rwx) : ORIGIN = 0x20000000, LENGTH = 24K }
_sp = 0x20006000;
ENTRY(reset)
SECTIONS {
  .text : { KEEP(*(.vectors)) *(.text*) *(.rodata*) . = ALIGN(4); _sidata = .; } > FLASH
  .data : AT(_sidata) { _sdata = .; *(.data*) . = ALIGN(4); _edata = .; } > RAM
  .bss (NOLOAD) : { _sbss = .; *(.bss*) *(COMMON) . = ALIGN(8); _ebss = .; } > RAM
  /DISCARD/ : { *(.ARM*) *(.comment) *(.note*) }
}
