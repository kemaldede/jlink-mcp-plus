import * as fs from "fs";
import * as path from "path";
import { ProbeBackend } from "../probe/backend";
import { planAreas } from "../firmware/service";
import { compare, outsideFlash, parseFirmware, uniform } from "../firmware/image";
import { BugHunt, Range } from "./hunt";
import { duration, lowStack } from "./report";
import { Symbols } from "./symbols";

const hex = (n: number) => `0x${(n >>> 0).toString(16)}`;

/** Starts a hunt from nothing but a connected chip, and keeps the last one. */
export class HuntService {
  current?: BugHunt;
  private starting = false;
  constructor(private readonly probe: ProbeBackend, private readonly root: string) {}

  async start(o: { hours: number; intervalMs: number; haltOnCapture: boolean; elfFile?: string; learnMs?: number; stillMs?: number }): Promise<{ ok: boolean; text: string }> {
    const no = (text: string) => ({ ok: false, text: `Not started: ${text}` });
    if (this.current?.active || this.starting) return no("a hunt is already running. Use bug_hunt_status or bug_hunt_stop.");
    this.starting = true;
    try {
      const [areas, ram] = [await this.probe.getFlashAreas(), await this.probe.getRamAreas()];
      if (!areas || !ram) return no(`the memory of ${this.probe.getDeviceName()} is not known. Check the name with search_devices.`);
      const flash = planAreas(areas).main;
      const got = await this.probe.readBlocks(flash);
      if (!got.ok) return no(`the firmware could not be read. ${got.error}`);
      if (got.blocks.every((b) => uniform(b) !== undefined && uniform(b) !== null)) {
        return no(got.blocks.every((b) => uniform(b) === 0xff) ? "the flash is empty, there is no firmware." : "the flash cannot be read. The chip is probably read-protected.");
      }
      const code = flash.map((r, i) => ({ address: r.address, data: got.blocks[i] }));

      const notes: string[] = [];
      let symbols: Symbols | undefined;
      if (o.elfFile) {
        const img = parseFirmware(o.elfFile), other = outsideFlash(img, areas);
        const same = img.segments.filter((s) => !other.some((x) => x.address === s.address)).every((s) => code.some((c) =>
          s.address >= c.address && s.address + s.data.length <= c.address + c.data.length &&
          compare(s.address, s.data, c.data.subarray(s.address - c.address, s.address - c.address + s.data.length)).bytes === 0));
        if (same) symbols = Symbols.fromElf(fs.readFileSync(o.elfFile));
        notes.push(symbols ? "The ELF matches the chip. Names are used." : same ? "The ELF has no names in it." : "The ELF does NOT match the firmware on the chip, so its names are not used.");
      }

      // A bootloader and an application each have a vector table. The chip knows which one is in use.
      const vtor = await this.probe.readMany([{ address: 0xe000ed08, size: 4 }]);
      const live = vtor.ok ? vtor.blocks[0].readUInt32LE(0) : 0;
      const table = code.some((c) => live >= c.address && live < c.address + c.data.length) ? live : code[0].address;

      let hunt: BugHunt;
      try {
        hunt = new BugHunt(this.probe, {
          device: this.probe.getDeviceName(), dir: this.newDir(), code, ram: ram as Range[], vectorTable: table,
          hours: o.hours, intervalMs: o.intervalMs, haltOnCapture: o.haltOnCapture, symbols, learnMs: o.learnMs, stillMs: o.stillMs,
        });
      } catch (e) { return no(e instanceof Error ? e.message : String(e)); }
      this.current = hunt;
      void hunt.run();

      const name = (a: number) => (symbols?.variable(a) ? `${symbols.variable(a)} (${hex(a)})` : hex(a));
      const plain = hunt.analysis.counters.filter((c) => c.sure && c.interruptStep !== undefined && c.otherStep !== undefined);
      return { ok: true, text: [
        `Bug hunt started on ${this.probe.getDeviceName()}. The CPU keeps running; nothing is written to the chip.`,
        `Found by itself in the firmware: ${hunt.queues.length} queue(s) to watch, ${hunt.analysis.activity.length} counters that show life, ${hunt.analysis.counters.length} variable(s) changed by both an interrupt and other code.`,
        ...plain.map((c) => `  RISK without waiting: ${name(c.address)} is changed without protection at ${hex(c.other[0].pc)}, and by an interrupt at ${hex(c.interrupt[0].pc)}. One change can be lost.`),
        ...hunt.analysis.taskStarts.filter((t) => !t.depth.recursive && t.depth.bytes + 104 > t.stackBytes).map((t) => `  RISK without waiting: task "${t.name}" can need ${t.depth.bytes} bytes of stack plus saved registers, but it has only ${t.stackBytes}.`),
        ...hunt.analysis.taskStarts.filter((t) => t.depth.recursive).map((t) => `  CHECK: the code of task "${t.name}" calls itself, so its stack need (it has ${t.stackBytes} bytes) has no fixed limit.`),
        ...notes,
        `Watching for up to ${duration(o.hours * 3_600_000)}, one check every ${o.intervalMs / 1000} s. On an alarm the CPU ${o.haltOnCapture ? "is stopped for a moment" : "is not stopped"}.`,
        `Report: ${hunt.reportFile}`,
        `Tell the user: this window must stay open, the PC must not sleep, and the J-Link must stay connected. Use the board as usual, so that the bug can happen.`,
        `Next: bug_hunt_status with waitSeconds.`,
      ].join("\n") };
    } finally { this.starting = false; }
  }

  status(): string {
    const h = this.current;
    if (!h) return "No bug hunt has been started in this session.";
    const time = duration((h.ended ?? Date.now()) - h.started);
    const head = `State: ${h.state}. Time: ${time}. Checks: ${h.polls}. Failed reads: ${h.failures}${h.failuresInRow ? ` (${h.failuresInRow} in a row: the chip does not answer now)` : ""}.`;
    if (h.active) {
      return [head, `Watched queues: ${h.queues.filter((q) => q.state === "watched").map((q) => hex(q.queue.count!)).join(", ") || "none"}.`,
        ...(h.os ? [`FreeRTOS tasks: ${[...h.os.tasks.values()].map((t) => `${t.name}${lowStack(t) ? ` (LOW STACK: ${t.neverUsed} bytes never used)` : ""}`).join(", ")}.`] : []),
        "Nothing has been caught yet.", ...h.events.slice(-4).map((e) => `  ${e}`), `Report so far: ${h.reportFile}`].join("\n");
    }
    let report = "";
    try { report = fs.readFileSync(h.reportFile, "utf8"); } catch (e) { report = `The report could not be read: ${(e as Error).message}`; }
    return `${head}\nReport: ${h.reportFile}\n\n${report}`;
  }

  async stop(): Promise<string> {
    const h = this.current;
    if (!h) return "No bug hunt has been started in this session.";
    if (h.active) { h.stop(); await h.waitForEnd(60_000); }
    return this.status();
  }

  private newDir(): string {
    fs.mkdirSync(this.root, { recursive: true });
    const d = new Date(), two = (n: number) => String(n).padStart(2, "0");
    const name = `${this.probe.getDeviceName().replace(/[^\w.-]/g, "_")}-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
    for (let i = 0; ; i++) {
      const dir = path.join(this.root, i ? `${name}-${i + 1}` : name);
      try { fs.mkdirSync(dir); return dir; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST" || i > 50) throw e; }
    }
  }
}
