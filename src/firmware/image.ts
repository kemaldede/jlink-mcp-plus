import * as fs from "fs";
import * as path from "path";

/** A firmware file as the bytes it puts at each address. */
export interface Segment { address: number; data: Buffer; }
export type ImageFormat = "elf" | "hex" | "srec" | "bin";
export interface FirmwareImage { format: ImageFormat; segments: Segment[]; size: number; }

export class ImageError extends Error {}

const hex8 = (n: number) => `0x${(n >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;

export function parseFirmware(file: string, baseAddress?: number): FirmwareImage {
  let raw: Buffer;
  try { raw = fs.readFileSync(file); }
  catch (e) { throw new ImageError(`Cannot read ${file}: ${(e as Error).message}`); }
  if (raw.length === 0) throw new ImageError(`${file} is empty.`);

  const ext = path.extname(file).toLowerCase();
  if (raw.length > 4 && raw.readUInt32BE(0) === 0x7f454c46) return image("elf", parseElf(raw));
  if ([".elf", ".axf", ".out"].includes(ext)) throw new ImageError(`${file} is not a valid ELF file.`);
  if ([".hex", ".ihex"].includes(ext)) return image("hex", parseIntelHex(raw.toString("latin1")));
  if ([".srec", ".mot", ".s19", ".s28", ".s37"].includes(ext)) return image("srec", parseSrec(raw.toString("latin1")));
  if (ext === ".bin") {
    if (baseAddress === undefined) throw new ImageError("A .bin file has no address in it. Give baseAddress, for example 0x08000000.");
    return image("bin", [{ address: baseAddress, data: raw }]);
  }
  throw new ImageError(`Unknown firmware file type "${ext}". Use .elf, .axf, .out, .hex, .srec, .mot or .bin.`);
}

function image(format: ImageFormat, segments: Segment[]): FirmwareImage {
  const merged = merge(segments);
  if (merged.length === 0) throw new ImageError("The file contains no firmware data.");
  return { format, segments: merged, size: merged.reduce((n, s) => n + s.data.length, 0) };
}

function merge(segments: Segment[]): Segment[] {
  const sorted = segments.filter((s) => s.data.length > 0).sort((a, b) => a.address - b.address);
  const out: { address: number; end: number; parts: Buffer[] }[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.address < last.end) throw new ImageError(`The file writes address ${hex8(s.address)} twice.`);
    if (last && s.address === last.end) { last.parts.push(s.data); last.end += s.data.length; }
    else out.push({ address: s.address, end: s.address + s.data.length, parts: [s.data] });
  }
  return out.map((s) => ({ address: s.address, data: Buffer.concat(s.parts) }));
}

function parseElf(b: Buffer): Segment[] {
  if (b.length < 52 || b[4] !== 1 || b[5] !== 1) throw new ImageError("Only 32-bit little-endian ELF files are supported.");
  const phoff = b.readUInt32LE(28), phentsize = b.readUInt16LE(42), phnum = b.readUInt16LE(44);
  const out: Segment[] = [];
  for (let i = 0; i < phnum; i++) {
    const p = phoff + i * phentsize;
    if (p + 32 > b.length) throw new ImageError("The ELF file is cut short.");
    const type = b.readUInt32LE(p), offset = b.readUInt32LE(p + 4), paddr = b.readUInt32LE(p + 12), filesz = b.readUInt32LE(p + 16);
    if (type !== 1 || filesz === 0) continue;
    if (offset + filesz > b.length) throw new ImageError("The ELF file is cut short.");
    // The physical address is where the bytes live in flash. The virtual one
    // is where .data is copied to in RAM.
    out.push({ address: paddr, data: b.subarray(offset, offset + filesz) });
  }
  return out;
}

function bytesOf(line: string, n: number, skip: number): Buffer {
  const body = line.slice(skip);
  if (body.length % 2 !== 0 || !/^[0-9A-Fa-f]*$/.test(body)) throw new ImageError(`Line ${n} is damaged.`);
  return Buffer.from(body, "hex");
}

function parseIntelHex(text: string): Segment[] {
  const out: Segment[] = [];
  let base = 0, ended = false;
  text.split(/\r?\n/).forEach((l, i) => {
    const line = l.trim();
    if (!line || ended) return;
    if (line[0] !== ":") throw new ImageError(`Line ${i + 1} is not Intel HEX.`);
    const b = bytesOf(line, i + 1, 1);
    if (b.length < 5 || b.length !== b[0] + 5) throw new ImageError(`Line ${i + 1} has the wrong length.`);
    if (b.reduce((a, x) => (a + x) & 0xff, 0) !== 0) throw new ImageError(`Line ${i + 1} has a wrong checksum. The file is damaged.`);
    const data = b.subarray(4, 4 + b[0]), type = b[3];
    if (type === 0) out.push({ address: base + b.readUInt16BE(1), data });
    else if (type === 1) ended = true;
    else if (type === 2) base = data.readUInt16BE(0) * 16;
    else if (type === 4) base = data.readUInt16BE(0) * 0x10000;
  });
  if (!ended) throw new ImageError("The HEX file has no end record. It may be cut short.");
  return out;
}

function parseSrec(text: string): Segment[] {
  const out: Segment[] = [];
  const addrLen: Record<string, number> = { "1": 2, "2": 3, "3": 4 };
  let ended = false;
  text.split(/\r?\n/).forEach((l, i) => {
    const line = l.trim();
    if (!line) return;
    if (!/^S[0-9]/.test(line)) throw new ImageError(`Line ${i + 1} is not an S-record.`);
    const b = bytesOf(line, i + 1, 2);
    if (b.length < 3 || b.length !== b[0] + 1) throw new ImageError(`Line ${i + 1} has the wrong length.`);
    if (b.reduce((a, x) => (a + x) & 0xff, 0) !== 0xff) throw new ImageError(`Line ${i + 1} has a wrong checksum. The file is damaged.`);
    if ("789".includes(line[1])) ended = true;
    const n = addrLen[line[1]];
    if (n) out.push({ address: b.readUIntBE(1, n), data: b.subarray(1 + n, b.length - 1) });
  });
  if (!ended) throw new ImageError("The S-record file has no end record. It may be cut short.");
  return out;
}

export interface Range { address: number; size: number; }

export interface Difference { bytes: number; ranges: Range[]; first?: { address: number; expected: number; actual: number }; }

/** Compare two equal-sized buffers. Nearby differences are joined into one range. */
export function compare(address: number, expected: Buffer, actual: Buffer, join = 64): Difference {
  const out: Difference = { bytes: 0, ranges: [] };
  const n = Math.max(expected.length, actual.length);
  for (let i = 0; i < n; i++) {
    if (expected[i] === actual[i]) continue;
    out.bytes++;
    out.first ??= { address: address + i, expected: expected[i], actual: actual[i] };
    const last = out.ranges[out.ranges.length - 1];
    if (last && address + i - (last.address + last.size) < join) last.size = address + i - last.address + 1;
    else out.ranges.push({ address: address + i, size: 1 });
  }
  return out;
}

/** The single value every byte has, or null when the bytes differ. */
export function uniform(b: Buffer): number | null {
  return b.length > 0 && b.every((x) => x === b[0]) ? b[0] : null;
}

/** Look at the first two words as a Cortex-M vector table. Returns a warning or null. */
export function vectorWarning(img: FirmwareImage): string | null {
  const s = img.segments[0];
  if (s.data.length < 8) return "The first block is too small to hold a vector table.";
  const sp = s.data.readUInt32LE(0), reset = s.data.readUInt32LE(4);
  if (!(sp >= 0x10000000 && sp < 0x40000000)) return `The first word (${hex8(sp)}) does not look like a stack address in RAM.`;
  if ((reset & 1) === 0) return `The reset address (${hex8(reset)}) is not valid Cortex-M code.`;
  const pc = (reset & ~1) >>> 0;
  return img.segments.some((x) => pc >= x.address && pc < x.address + x.data.length)
    ? null : `The reset address (${hex8(reset)}) points outside this file.`;
}

/** Parts of the image that do not fit in any of the chip's flash areas. */
export function outsideFlash(img: FirmwareImage, areas: Range[]): Range[] {
  return img.segments
    .filter((s) => !areas.some((a) => s.address >= a.address && s.address + s.data.length <= a.address + a.size))
    .map((s) => ({ address: s.address, size: s.data.length }));
}

export const formatRange = (r: Range) => `${hex8(r.address)}-${hex8(r.address + r.size - 1)} (${r.size} bytes)`;
export { hex8 };
