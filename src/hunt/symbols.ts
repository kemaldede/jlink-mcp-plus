/** Names of variables and functions from an ELF file. */
interface Sym { address: number; size: number; name: string; }

export class Symbols {
  private constructor(private readonly data: Sym[], private readonly code: Sym[]) {}

  static fromElf(b: Buffer): Symbols | undefined {
    if (b.length < 52 || b.readUInt32BE(0) !== 0x7f454c46 || b[4] !== 1 || b[5] !== 1) return undefined;
    const shoff = b.readUInt32LE(32), size = b.readUInt16LE(46), count = b.readUInt16LE(48);
    const section = (i: number) => {
      const p = shoff + i * size;
      return i < count && p + 40 <= b.length ? { type: b.readUInt32LE(p + 4), offset: b.readUInt32LE(p + 16), size: b.readUInt32LE(p + 20), link: b.readUInt32LE(p + 24) } : undefined;
    };
    const data: Sym[] = [], code: Sym[] = [];
    let last: number | undefined;
    for (let i = 0; i < count; i++) {
      const s = section(i), strings = s?.type === 2 ? section(s.link) : undefined;
      if (!s || !strings) continue;
      for (let p = s.offset; p + 16 <= Math.min(s.offset + s.size, b.length); p += 16) {
        const start = strings.offset + b.readUInt32LE(p), end = b.indexOf(0, start), type = b[p + 12] & 15;
        if (type === 0 && end > start && end - start < 16 && /^(_ebss|__bss_end__|__bss_end|_end|end)$/.test(b.toString("latin1", start, end))) last = Math.max(last ?? 0, b.readUInt32LE(p + 4));
        if ((type !== 1 && type !== 2) || start >= b.length || end <= start) continue;
        const address = b.readUInt32LE(p + 4);
        (type === 1 ? data : code).push({ address: type === 2 ? (address & ~1) >>> 0 : address, size: b.readUInt32LE(p + 8), name: b.toString("latin1", start, end) });
      }
    }
    const order = (x: Sym[]) => x.sort((a, c) => a.address - c.address);
    if (data.length + code.length === 0) return undefined;
    const out = new Symbols(order(data), order(code));
    out.endOfVariables = last;
    return out;
  }

  private static find(list: Sym[], a: number): string | undefined {
    const s = list.find((x) => a >= x.address && a < x.address + Math.max(1, x.size));
    return s && (a === s.address ? s.name : `${s.name}+${a - s.address}`);
  }
  /** Address of a variable, by name. */
  address(name: string): number | undefined { return this.data.find((s) => s.name === name)?.address; }
  /** First address after all variables, from the linker script's own symbols. */
  endOfVariables?: number;
  variable(a: number): string | undefined { return Symbols.find(this.data, a); }
  fn(a: number): string | undefined { return Symbols.find(this.code, a)?.replace(/\+\d+$/, ""); }
}
