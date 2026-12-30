import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import { ProbeBackend } from "../probe/backend";
import {
  FirmwareImage, Range, compare, formatRange, hex8, outsideFlash, parseFirmware, uniform, vectorWarning,
} from "./image";

export interface BackupPart extends Range { file: string; sha256: string; data: Buffer; main: boolean; }
export interface BackupResult { ok: boolean; text: string; dir?: string; parts: BackupPart[]; }
export interface StepResult { success: boolean; text: string; /** Leave the CPU stopped, whatever it did before. */ stayHalted?: boolean; }

/** Bigger than any on-chip flash: an external memory that J-Link also knows. */
const MAX_AREA = 16 * 1024 * 1024;
/** Smaller than this is option bytes or factory data, not firmware. */
const MIN_MAIN = 8 * 1024;

const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

/** Which flash areas to copy, and which to leave out and say so. */
export function planAreas(areas: Range[]): { main: Range[]; small: Range[]; skipped: Range[] } {
  const external = (a: Range) => a.size > MAX_AREA || (a.address >= 0x60000000 && a.address < 0xa0000000);
  const inside = areas.filter((a) => !external(a));
  return {
    main: inside.filter((a) => a.size >= MIN_MAIN),
    small: inside.filter((a) => a.size < MIN_MAIN),
    skipped: areas.filter(external),
  };
}

/**
 * Backup, compare, flash and erase.
 *
 * Success is never taken from the probe software's exit code or its messages.
 * It is decided by reading the flash back and comparing bytes.
 */
export class FirmwareService {
  constructor(private readonly probe: ProbeBackend, private readonly backupRoot: string) {}

  async backup(label = "backup"): Promise<BackupResult> {
    const fail = (text: string): BackupResult => ({ ok: false, text, parts: [] });
    const areas = await this.probe.getFlashAreas();
    if (!areas || areas.length === 0) return fail(`The flash size of ${this.probe.getDeviceName()} is not known, so a full backup is not possible.`);
    const plan = planAreas(areas);
    if (plan.main.length === 0) return fail(`No on-chip flash is listed for ${this.probe.getDeviceName()}.`);

    // Two separate reads, each with its own connection. J-Link caches flash
    // within one connection, so a second read there would prove nothing.
    const first = await this.probe.readBlocks(plan.main);
    if (!first.ok) return fail(`Could not read the flash: ${first.error}`);
    const second = await this.probe.readBlocks(plan.main);
    if (!second.ok) return fail(`Could not read the flash a second time: ${second.error}`);
    for (let i = 0; i < plan.main.length; i++) {
      const d = compare(plan.main[i].address, first.blocks[i], second.blocks[i]);
      if (d.bytes > 0) {
        return fail(`Two reads of the flash gave different data (${d.bytes} bytes, first at ${hex8(d.first!.address)}). ` +
          `Nothing was saved. Lower the speed with set_speed, or halt the CPU first if the firmware writes to its own flash.`);
      }
    }
    if (first.blocks.every((b) => uniform(b) === 0)) {
      return fail("The whole flash reads as 00. The chip is probably read-protected, so this is not a usable backup. Nothing was saved.");
    }

    const notes: string[] = [];
    if (first.blocks.every((b) => uniform(b) === 0xff)) notes.push("The flash is empty (all FF). There is no firmware in this backup.");

    const ranges = plan.main.map((r, i) => ({ ...r, data: first.blocks[i], main: true }));
    for (const r of plan.small) {
      const got = await this.probe.readBlocks([r]);
      if (got.ok) ranges.push({ ...r, data: got.blocks[0], main: false });
      else notes.push(`Not saved: ${formatRange(r)}, settings area. It could not be read.`);
    }
    for (const r of plan.skipped) notes.push(`Not saved: ${formatRange(r)}, external memory.`);

    let dir: string;
    const parts: BackupPart[] = [];
    try {
      dir = this.newBackupDir(label);
      for (const r of ranges) {
        const file = path.join(dir, `${r.main ? "flash" : "settings"}-${hex8(r.address).slice(2)}.bin`);
        fs.writeFileSync(file, r.data, { flag: "wx" });
        // Read it back from disk: a full or read-only disk must not look like a backup.
        if (!fs.readFileSync(file).equals(r.data)) return fail(`The backup file ${file} is damaged on disk.`);
        parts.push({ address: r.address, size: r.size, file, sha256: sha(r.data), data: r.data, main: r.main });
      }
      fs.writeFileSync(path.join(dir, "backup.json"), JSON.stringify({
        device: this.probe.getDeviceName(), created: new Date().toISOString(), notes,
        parts: parts.map((p) => ({ file: path.basename(p.file), address: hex8(p.address), size: p.size, sha256: p.sha256 })),
      }, null, 2) + "\n", { flag: "wx" });
    } catch (e) {
      return fail(`Could not save the backup: ${(e as Error).message}`);
    }

    return {
      ok: true, dir, parts,
      text: [
        `Backup saved in ${dir}`,
        ...parts.map((p) => `  ${path.basename(p.file)}  ${formatRange(p)}  sha256 ${p.sha256.slice(0, 16)}`),
        `Read twice; both reads were identical.`,
        ...notes,
        `To restore it: flash ${parts.filter((p) => p.main).map((p) => `${path.basename(p.file)} at ${hex8(p.address)}`).join(", ")}.`,
      ].join("\n"),
    };
  }

  /** Compare a firmware file with the flash. Reads only. */
  async verify(file: string, baseAddress?: number): Promise<StepResult & { matches?: boolean }> {
    const img = parseFirmware(file, baseAddress);
    const areas = await this.probe.getFlashAreas();
    // An ELF can also carry blocks for RAM. Those say nothing about the flash.
    const outside = areas ? outsideFlash(img, areas) : [];
    const segments = img.segments.filter((s) => !outside.some((o) => o.address === s.address));
    if (segments.length === 0) return { success: false, text: `Nothing in ${file} belongs in this chip's flash. Is it for another chip?` };

    const got = await this.probe.readBlocks(segments.map((s) => ({ address: s.address, size: s.data.length })));
    if (!got.ok) return { success: false, text: `Could not read the flash: ${got.error}` };

    let bytes = 0, total = 0;
    const lines: string[] = [];
    segments.forEach((s, i) => {
      const d = compare(s.address, s.data, got.blocks[i]);
      bytes += d.bytes; total += s.data.length;
      lines.push(`  ${formatRange({ address: s.address, size: s.data.length })}: ${d.bytes === 0 ? "identical" : `${d.bytes} bytes differ`}`);
      for (const r of d.ranges.slice(0, 5)) lines.push(`    differs at ${formatRange(r)}`);
      if (d.ranges.length > 5) lines.push(`    and ${d.ranges.length - 5} more places`);
    });
    for (const o of outside) lines.push(`  ${formatRange(o)}: not checked, it is not in flash`);

    const matches = bytes === 0;
    const share = ((total - bytes) / total) * 100;
    const verdict = matches
      ? `MATCH: all ${total} bytes of ${path.basename(file)} are in the chip's flash.`
      : `DIFFERENT: ${bytes} of ${total} bytes are not the same (${share.toFixed(1)}% equal).`;
    const advice = matches ? "" : img.format === "elf"
      ? "\nDo not load this ELF for debugging: its function names and line numbers can be wrong for this chip."
      : "";
    return { success: true, matches, text: `${verdict}\n${lines.join("\n")}${advice}` };
  }

  async flash(file: string, baseAddress: number | undefined, opts: { backup: boolean; start: boolean }): Promise<StepResult> {
    const img = parseFirmware(file, baseAddress);
    const areas = await this.probe.getFlashAreas();
    if (!areas) return { success: false, text: `The flash layout of ${this.probe.getDeviceName()} is not known, so the file cannot be checked. Nothing was written.` };
    const outside = outsideFlash(img, areas);
    if (outside.length > 0) {
      return { success: false, text: `Nothing was written. This file does not fit in the flash of ${this.probe.getDeviceName()}:\n` +
        outside.map((r) => `  ${formatRange(r)}`).join("\n") };
    }
    const lines = [`File: ${path.basename(file)}, ${img.size} bytes, ${img.segments.map((s) => formatRange({ address: s.address, size: s.data.length })).join(", ")}`];
    const warning = vectorWarning(img);
    if (warning) lines.push(`Warning: ${warning}`);

    let saved: BackupResult | undefined;
    if (opts.backup) {
      saved = await this.backup("before-flash");
      if (!saved.ok) return { success: false, text: `Nothing was written, because the backup failed.\n${saved.text}\nUse skipBackup only if the user accepts losing the firmware that is on the chip.` };
      lines.push(saved.text);
      if (this.contains(saved.parts, img)) {
        lines.push("The chip already has exactly this firmware. Nothing was written.");
        return { success: true, text: lines.join("\n") };
      }
    } else lines.push("No backup was made (skipBackup).");

    // Work on a private copy: what was checked is then what is written, and
    // J-Link gets a path without spaces.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jlink-mcp-"));
    let note: string;
    let after: Awaited<ReturnType<ProbeBackend["readBlocks"]>>;
    try {
      const copy = path.join(dir, `image${img.format === "bin" ? ".bin" : img.format === "elf" ? ".elf" : img.format === "hex" ? ".hex" : ".srec"}`);
      fs.copyFileSync(file, copy);
      const again = parseFirmware(copy, baseAddress);
      if (again.size !== img.size || again.segments.some((s, i) => !s.data.equals(img.segments[i].data))) {
        return { success: false, text: `Nothing was written: ${file} changed while it was being checked.` };
      }
      const r = await this.probe.programFile(copy, img.format === "bin" ? baseAddress : undefined);
      note = r.success ? "" : ` The J-Link reported: ${r.error || r.output}`;
      after = await this.probe.readBlocks(img.segments.map((s) => ({ address: s.address, size: s.data.length })));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }

    const restore = saved?.dir ? `\nThe old firmware is in ${saved.dir}.` : "";
    if (!after.ok) {
      return { success: false, stayHalted: true, text: `${lines.join("\n")}\nFLASH NOT CONFIRMED: the flash could not be read back (${after.error}).${note} Treat the chip as having damaged firmware.${restore}` };
    }
    let wrong = 0, first = "";
    img.segments.forEach((s, i) => {
      const d = compare(s.address, s.data, after.blocks[i]);
      wrong += d.bytes;
      if (d.first && !first) first = hex8(d.first.address);
    });
    if (wrong > 0) {
      return { success: false, stayHalted: true, text: `${lines.join("\n")}\nFLASH FAILED: ${wrong} of ${img.size} bytes are wrong, first at ${first}.${note} The firmware was not started.${restore}` };
    }
    lines.push(`Written and checked: all ${img.size} bytes match the file.`);
    if (saved) lines.push(...await this.changesOutside(saved.parts, img.segments.map((s) => ({ address: s.address, size: s.data.length }))));

    if (!opts.start) { lines.push("The new firmware was not started."); return { success: true, stayHalted: true, text: lines.join("\n") }; }
    const started = await this.probe.reset(false);
    lines.push(started.success ? "The chip was reset and the new firmware was started." : `The new firmware could not be started: ${started.error || started.output}`);
    return { success: started.success, text: lines.join("\n") };
  }

  async erase(range: Range | undefined, opts: { backup: boolean }): Promise<StepResult> {
    const areas = await this.probe.getFlashAreas();
    if (!areas) return { success: false, text: `The flash layout of ${this.probe.getDeviceName()} is not known. Nothing was erased.` };
    if (range && !areas.some((a) => range.address >= a.address && range.address + range.size <= a.address + a.size)) {
      return { success: false, text: `Nothing was erased: ${formatRange(range)} is not inside this chip's flash.\nFlash areas:\n${areas.map((a) => `  ${formatRange(a)}`).join("\n")}` };
    }
    const lines: string[] = [];
    let saved: BackupResult | undefined;
    if (opts.backup) {
      saved = await this.backup("before-erase");
      if (!saved.ok) return { success: false, text: `Nothing was erased, because the backup failed.\n${saved.text}\nUse skipBackup only if the user accepts losing the firmware that is on the chip.` };
      lines.push(saved.text);
    } else lines.push("No backup was made (skipBackup).");

    const r = range ? await this.probe.eraseRange(range.address, range.size) : await this.probe.erase();
    const note = r.success ? "" : ` The J-Link reported: ${r.error || r.output}`;
    const target = range ? [range] : planAreas(areas).main;
    const after = await this.probe.readBlocks(target);
    if (!after.ok) return { success: false, stayHalted: true, text: `${lines.join("\n")}\nERASE NOT CONFIRMED: the flash could not be read back (${after.error}).${note}` };
    const left = after.blocks.reduce((n, b) => n + b.reduce((m, x) => m + (x === 0xff ? 0 : 1), 0), 0);
    if (left > 0) return { success: false, stayHalted: true, text: `${lines.join("\n")}\nERASE FAILED: ${left} bytes are not empty.${note}` };
    lines.push(`Erased and checked: ${target.map(formatRange).join(", ")} is empty.`);
    if (range && saved) lines.push(...await this.changesOutside(saved.parts, [range]));
    lines.push("The CPU was left stopped, because its firmware is now missing or incomplete.");
    return { success: true, stayHalted: true, text: lines.join("\n") };
  }

  private contains(parts: BackupPart[], img: FirmwareImage): boolean {
    return img.segments.every((s) => parts.some((p) =>
      s.address >= p.address && s.address + s.data.length <= p.address + p.size &&
      p.data.subarray(s.address - p.address, s.address - p.address + s.data.length).equals(s.data)));
  }

  /** Flash works in whole sectors, so a change can reach further than asked. */
  private async changesOutside(before: BackupPart[], wanted: Range[]): Promise<string[]> {
    const main = before.filter((p) => p.main);
    const now = await this.probe.readBlocks(main);
    if (!now.ok) return [`The rest of the flash could not be checked: ${now.error}`];
    const extra: Range[] = [];
    main.forEach((p, i) => {
      const old = Buffer.from(p.data), cur = Buffer.from(now.blocks[i]);
      for (const w of wanted) {
        const from = Math.max(w.address, p.address) - p.address, to = Math.min(w.address + w.size, p.address + p.size) - p.address;
        if (to > from) { old.fill(0, from, to); cur.fill(0, from, to); }
      }
      extra.push(...compare(p.address, old, cur).ranges);
    });
    if (extra.length === 0) return ["Nothing else in the flash changed."];
    return ["Other parts of the flash also changed (flash is erased in whole sectors):",
      ...extra.slice(0, 8).map((r) => `  ${formatRange(r)}`),
      ...(extra.length > 8 ? [`  and ${extra.length - 8} more places`] : [])];
  }

  private newBackupDir(label: string): string {
    fs.mkdirSync(this.backupRoot, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
    const name = `${this.probe.getDeviceName().replace(/[^\w.-]/g, "_")}-${stamp}-${label}`;
    for (let i = 0; ; i++) {
      const dir = path.join(this.backupRoot, i === 0 ? name : `${name}-${i + 1}`);
      try { fs.mkdirSync(dir); return dir; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST" || i > 50) throw e; }
    }
  }
}
