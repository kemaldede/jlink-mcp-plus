import * as fs from "fs";
import * as path from "path";
import { Analysis, Queue, analyzeFirmware } from "./analyze";
import { CodeSegment, ThumbTracer } from "./thumb";
import { Symbols } from "./symbols";
import { FreeRtos, Memory, Task, memoryOf } from "./freertos";
import { lowStack, reportText } from "./report";

export interface Range { address: number; size: number; }
type Read = { ok: true; blocks: Buffer[] } | { ok: false; error: string };

/** What the hunt needs from a probe. Everything here only reads, except captureHalted, which stops the CPU for a moment. */
export interface HuntProbe {
  /** Many small reads in one connection, in order, without stopping the CPU. */
  readMany(ranges: Range[]): Promise<Read>;
  /** Large reads, without stopping the CPU. */
  readBlocks(ranges: Range[]): Promise<Read>;
  /** Stop, read registers and memory, and run again if it was running. */
  captureHalted(ranges: Range[]): Promise<{ ok: true; registers: string; blocks: Buffer[]; runningAgain: boolean } | { ok: false; error: string; runningAgain?: boolean }>;
}

export interface HuntOptions {
  device: string; dir: string; code: CodeSegment[]; ram: Range[]; vectorTable: number;
  hours: number; intervalMs: number; haltOnCapture: boolean; symbols?: Symbols;
  learnPolls?: number; learnMs?: number;
  /** How long a busy task must do nothing before that is an alarm. */
  stillMs?: number;
}

export type HuntState = "learning" | "watching" | "capturing" | "found" | "not-found" | "stopped" | "failed";
export type AlarmKind = "queue" | "queue-already" | "halted" | "lockup" | "fault" | "in-fault-handler" | "interrupt-storm" | "restart" | "main-stuck" |
  "interrupts-stopped" | "task-stack" | "deadlock" | "task-stopped" | "task-starved";
let wall = Date.now(), ticks = performance.now(), time = wall;
/** The time of day, but it never goes back. A PC or WSL that sets its clock back would otherwise delay an alarm. */
function now(): number {
  const w = Date.now(), p = performance.now();
  time += w >= wall ? w - wall : p - ticks;
  wall = w; ticks = p;
  return time;
}

export interface QueueSample { at: number; count: number; write: number; read: number; difference: number; }
export interface Alarm {
  kind: AlarmKind; at: number; queue?: Queue; length?: number;
  /** Signed: how many elements the count is short of. */
  missing?: number;
  samples?: QueueSample[]; vector?: number; cfsr?: number; hfsr?: number; interruptsAlive?: boolean; counters?: number[];
  /** RTOS: the tasks this is about, and the task that keeps the CPU. */
  tasks?: Task[]; running?: string; already?: boolean;
  /** Tasks whose record was destroyed by this overflow. */
  overwrote?: string[];
}
export interface WatchedQueue { queue: Queue; lengths: number[]; proof: Map<number, number>; state: "watched" | "not-used"; }
export interface Capture {
  files: string[]; notes: string[]; objects: Map<number, string>; registers?: string; pcs?: number[]; log?: string; halted: boolean;
}

/** Debug and system registers. Reading these has no effect on the firmware; peripheral registers are never read. */
const DHCSR = 0xe000edf0, ICSR = 0xe000ed04, CFSR = 0xe000ed28, DWT_PCSR = 0xe000101c;
const ROUNDS = 8;
const GIVE_UP_MS = 30 * 60_000;

const mod = (a: number, n: number) => ((a % n) + n) % n;
const uint = (b: Buffer, o: number, w: number) => (w === 1 ? b.readUInt8(o) : w === 2 ? b.readUInt16LE(o) : b.readUInt32LE(o));

interface Var { address: number; width: number; }
interface Life extends Var { where: string; root?: number; values: number[]; times: number[]; steady?: boolean; alive?: boolean; rate: number; still: number; }

/** What is remembered about one task between two looks. */
interface TaskWatch { print?: string; changes: number; looks: number; still: number; stillSince: number; guard: string; bad: number; gone: number; learned?: boolean; }
export interface StackUse { size: number; /** Bytes from the top to the lowest place that changed. */ seen: number; }

/** Put variables that are close together in one read. Reading the RAM between them does nothing. */
export function group(vars: Var[], gap = 32): Range[] {
  const out: Range[] = [];
  for (const v of [...vars].sort((a, b) => a.address - b.address)) {
    const last = out[out.length - 1], end = v.address + v.width;
    if (last && v.address <= last.address + last.size + gap) last.size = Math.max(last.size, end - last.address);
    else out.push({ address: v.address, size: v.width });
  }
  return out;
}

export class BugHunt {
  state: HuntState = "learning";
  readonly analysis: Analysis & { tracer: ThumbTracer };
  readonly queues: WatchedQueue[];
  readonly started = now();
  ended?: number;
  alarm?: Alarm;
  capture?: Capture;
  polls = 0; failures = 0; failuresInRow = 0;
  events: string[] = [];
  private failingSince = 0;
  private readonly life: Life[];
  private readonly fast: Range[]; private readonly slow: Range[];
  private baseFaults?: { cfsr: number; hfsr: number };
  private busiest = new Map<number, number>();
  os?: FreeRtos;
  /** Use of the main stack that was seen while watching. */
  mainStack?: StackUse;
  heap?: { free: number; lowest: number };
  private readonly tasks = new Map<number, TaskWatch>();
  private runningLately: string[] = [];
  /** Tasks whose record disappeared: deleted, or overwritten. */
  private readonly lost: { name: string; tcb: number }[] = [];
  private lookNow = false;
  /** A stack that is full, found while collecting evidence for another alarm. */
  overflow?: { task: Task; overwrote: string[] };
  private stackBase?: Buffer;
  private circle = ""; private interruptsStill = 0;
  private suspect = 0;
  private stormVector = 0; private stormPolls = 0;
  private stopAsked = false;
  private wake?: () => void;
  private readonly waiters = new Set<() => void>();
  readonly reportFile: string;

  constructor(private readonly probe: HuntProbe, readonly opts: HuntOptions) {
    this.analysis = analyzeFirmware(opts.code, opts.ram, opts.vectorTable, opts.symbols?.endOfVariables);
    // Without a count there is nothing to compare the two indexes with.
    this.queues = this.analysis.queues.filter((q) => q.count !== undefined && q.lengths.length > 0)
      .map((queue) => ({ queue, lengths: [...queue.lengths], proof: new Map(), state: "watched" as const }));
    this.life = this.analysis.activity.slice(0, 200).map((a) => ({ ...a, values: [], times: [], rate: 0, still: 0 }));
    const q = this.queues.flatMap(({ queue: x }) => [{ address: x.writeIndex, width: x.indexWidth }, { address: x.readIndex, width: x.indexWidth }, { address: x.count!, width: x.countWidth! }]);
    this.fast = [{ address: DHCSR, size: 4 }, { address: ICSR, size: 4 }, ...group([...q, ...this.analysis.switchReads.map((address) => ({ address, width: 4 }))])];
    this.slow = [{ address: CFSR, size: 8 }, ...group(this.life)];
    fs.mkdirSync(opts.dir, { recursive: true });
    this.reportFile = path.join(opts.dir, "report.md");
    fs.writeFileSync(path.join(opts.dir, "analysis.json"), JSON.stringify(this.analysis, (_k, v) => (typeof v === "number" && v > 0xffff ? `0x${v.toString(16)}` : v), 2));
    this.event("start", `${opts.device}: ${this.analysis.functions} functions, ${this.queues.length} queues, ${this.analysis.counters.length} shared variables`);
    this.writeReport();
  }

  get active(): boolean { return this.state === "learning" || this.state === "watching" || this.state === "capturing"; }

  private event(kind: string, text: string): void {
    const line = `${new Date().toISOString()} ${kind} ${text}`;
    this.events.push(line);
    if (this.events.length > 400) this.events.splice(1, 100);
    try { fs.appendFileSync(path.join(this.opts.dir, "events.log"), line + "\n"); } catch { /* the report still says what was found */ }
  }
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      this.wake = () => { clearTimeout(t); resolve(); };
    });
  }

  stop(): void { this.stopAsked = true; this.wake?.(); }

  /** Resolves when the hunt ends or the time is over. */
  waitForEnd(ms: number): Promise<void> {
    if (!this.active) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); this.waiters.delete(done); resolve(); };
      const t = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  async run(): Promise<void> {
    try { await this.loop(); }
    catch (e) { this.event("error", e instanceof Error ? e.message : String(e)); this.finish("failed"); }
  }

  private finish(state: HuntState): void {
    if (!this.active) return;
    this.state = state; this.ended = now();
    this.event("end", state);
    this.writeReport();
    for (const w of [...this.waiters]) w();
  }
  /** The server is closing. Leave a report that says how far it got. */
  closeNow(): void { this.stopAsked = true; this.finish("stopped"); }

  private writeReport(): void {
    const tmp = this.reportFile + ".tmp";
    try { fs.writeFileSync(tmp, reportText(this)); fs.renameSync(tmp, this.reportFile); }
    catch (e) { this.event("error", `report: ${e instanceof Error ? e.message : e}`); }
  }

  private async loop(): Promise<void> {
    const learn = this.opts.learnPolls ?? 6, deadline = this.started + this.opts.hours * 3_600_000;
    await this.snapshot(true);
    while (!this.stopAsked && now() < deadline) {
      const alarm = await this.poll(this.state === "learning");
      if (this.stopAsked) break;
      if (alarm) { await this.captureNow(alarm); return; }
      if (this.failingSince && now() - this.failingSince > GIVE_UP_MS) { this.finish("failed"); return; }
      if (this.state === "learning" && this.polls >= learn) {
        const early = this.finishLearning();
        if (early) { await this.captureNow(early); return; }
        this.state = "watching";
        await this.snapshot();
        this.writeReport();
      }
      const wait = this.state === "learning" ? this.opts.learnMs ?? 1500 : this.opts.intervalMs;
      await this.sleep(this.suspect > 0 ? Math.min(wait, 300) : wait * Math.min(1 + this.failuresInRow, 6));
    }
    if (!this.failingSince) await this.snapshot(); // the report shows how full the stacks are at the end
    this.finish(this.stopAsked ? "stopped" : "not-found");
  }

  private readonly inRam = (a: number) => this.opts.ram.some((r) => a >= r.address && a < r.address + r.size);

  /** Look at the whole RAM: which tasks exist, and how much of each stack was ever used. */
  private async snapshot(first = false): Promise<void> {
    const total = this.opts.ram.reduce((n, r) => n + r.size, 0);
    if (total > 1024 * 1024) { if (first) this.event("note", "the RAM is too large to search for tasks regularly"); if (!first) return; }
    const r = await this.probe.readBlocks(this.opts.ram);
    if (r.ok) this.look(r.blocks);
  }
  private look(blocks: Buffer[]): void {
    const ram = this.opts.ram.map((x, i) => ({ address: x.address, data: blocks[i] }));
    const found = FreeRtos.find(ram, this.analysis.tracer, { size: new Map(this.analysis.taskStarts.map((t) => [t.name, t.stackBytes])), readyLists: this.opts.symbols?.address("pxReadyTasksLists") });
    if (found) {
      const names = [...found.tasks.values()].map((t) => t.name).sort().join(", ");
      if (names !== [...(this.os?.tasks.values() ?? [])].map((t) => t.name).sort().join(", ")) this.event("tasks", `FreeRTOS: ${names}`);
      this.os = found;
      const m = memoryOf(ram);
      for (const t of found.tasks.values()) if (!this.tasks.has(t.tcb)) this.tasks.set(t.tcb, { changes: 0, looks: 0, still: 0, stillSince: 0, guard: found.guard(m, t), bad: 0, gone: 0 });
      for (const tcb of this.tasks.keys()) if (!found.tasks.has(tcb)) this.tasks.delete(tcb);
    }
    const heap = ["xFreeBytesRemaining", "xMinimumEverFreeBytesRemaining"].map((n) => this.opts.symbols?.address(n)).map((a) => (a === undefined ? undefined : memoryOf(ram).word(a)));
    if (heap[0] !== undefined && heap[1] !== undefined) this.heap = { free: heap[0], lowest: heap[1] };

    // The main stack is not filled with a pattern, so its use shows only where memory changes.
    const { top, limit } = this.analysis.mainStack, area = ram.find((x) => limit !== undefined && limit >= x.address && top <= x.address + x.data.length);
    if (limit === undefined || !area || top - limit > 1024 * 1024) return;
    const now = area.data.subarray(limit - area.address, top - area.address);
    if (!this.stackBase) { this.stackBase = Buffer.from(now); this.mainStack = { size: now.length, seen: 0 }; return; }
    let i = 0;
    while (i < now.length && now[i] === this.stackBase[i]) i++;
    this.mainStack!.seen = Math.max(this.mainStack!.seen, now.length - i);
  }

  private async read(): Promise<{ rounds: Buffer[][]; slow: Buffer[]; tasks: Memory; at: number } | null> {
    const own = this.os?.watchRanges(this.inRam) ?? [];
    const list = [...Array(ROUNDS)].flatMap(() => this.fast).concat(this.slow, own);
    const r = await this.probe.readMany(list);
    if (!r.ok) {
      this.failures++; this.failuresInRow++;
      if (this.failuresInRow === 1) { this.failingSince = now(); this.event("read-failed", r.error.split("\n")[0]); }
      return null;
    }
    const n = this.fast.length;
    return { rounds: [...Array(ROUNDS)].map((_, i) => r.blocks.slice(i * n, (i + 1) * n)), slow: r.blocks.slice(ROUNDS * n, ROUNDS * n + this.slow.length), at: now(),
      tasks: memoryOf(own.map((x, i) => ({ address: x.address, data: r.blocks[ROUNDS * n + this.slow.length + i] }))) };
  }
  private pick(ranges: Range[], blocks: Buffer[], v: Var): number {
    const i = ranges.findIndex((r) => v.address >= r.address && v.address + v.width <= r.address + r.size);
    return uint(blocks[i], v.address - ranges[i].address, v.width);
  }
  private queueSample(q: Queue, blocks: Buffer[], length: number, at: number): QueueSample {
    const get = (address: number, width: number) => this.pick(this.fast, blocks, { address, width });
    const write = get(q.writeIndex, q.indexWidth), read = get(q.readIndex, q.indexWidth), count = get(q.count!, q.countWidth!);
    return { at, count, write, read, difference: mod(write - read, length) };
  }
  private static fits(s: QueueSample, length: number): boolean {
    return s.write < length && s.read < length && s.count <= length && mod(s.write - s.read - s.count, length) === 0;
  }

  private async poll(learning: boolean): Promise<Alarm | null> {
    const wasFailing = this.failuresInRow;
    const got = await this.read();
    if (!got) return null;
    if (wasFailing) { this.event("read-ok", `after ${wasFailing} failed reads`); this.failuresInRow = 0; this.failingSince = 0; }
    this.polls++;
    const { rounds, slow, at } = got;

    // The CPU itself.
    const dhcsr = rounds.map((b) => b[0].readUInt32LE(0)), vectors = rounds.map((b) => b[1].readUInt32LE(0) & 0x1ff);
    if (dhcsr.every((d) => d & (1 << 19))) return { kind: "lockup", at };
    if (dhcsr.every((d) => d & (1 << 17))) return { kind: "halted", at };
    const cfsr = slow[0].readUInt32LE(0), hfsr = slow[0].readUInt32LE(4) >>> 0;
    if (!this.baseFaults) {
      this.baseFaults = { cfsr, hfsr };
      if (cfsr || hfsr) this.event("note", `fault bits were already set at the start: CFSR=${cfsr.toString(16)} HFSR=${hfsr.toString(16)}`);
    } else if ((cfsr & ~this.baseFaults.cfsr) || (hfsr & ~this.baseFaults.hfsr)) return { kind: "fault", at, cfsr, hfsr };

    let suspect = false;
    const v = vectors[0], stuckIn = v !== 0 && vectors.every((x) => x === v) ? v : 0;
    if (stuckIn >= 3 && stuckIn <= 6) {
      suspect = true;
      if (this.suspect >= 1) return { kind: "in-fault-handler", at, vector: stuckIn, cfsr, hfsr };
    }
    if (learning) { if (stuckIn) this.busiest.set(stuckIn, (this.busiest.get(stuckIn) ?? 0) + 1); }
    else if (stuckIn >= 14 && !this.busiest.has(stuckIn)) {
      this.stormPolls = this.stormVector === stuckIn ? this.stormPolls + 1 : 1; this.stormVector = stuckIn;
      if (this.stormPolls >= 5) return { kind: "interrupt-storm", at, vector: stuckIn };
    } else this.stormPolls = 0;

    // Signs of life, restart, and a main program that has stopped.
    let alarm = this.checkLife(slow, at, learning, wasFailing > 0);
    alarm ??= this.checkTasks(got.tasks, rounds, at, learning);
    if (this.lookNow) {
      this.lookNow = false;
      await this.snapshot();
      const o = this.findOverflow();
      if (o?.overwrote.length && o.task.neverUsed !== undefined) return { kind: "task-stack", at, tasks: [o.task], overwrote: o.overwrote };
    }
    if (alarm) return alarm;

    // The queues. Between two instructions the numbers may disagree for a
    // moment, so only a rule that is broken in every sample counts, twice.
    for (const w of this.queues) {
      if (w.state !== "watched") continue;
      const best = this.bestLength(w);
      const samples = rounds.map((b) => this.queueSample(w.queue, b, best, at));
      const ok = w.lengths.filter((n) => samples.some((s) => BugHunt.fits(s, n)));
      if (learning) this.learnQueue(w, samples);
      if (ok.length > 0) {
        for (const s of samples) if (s.write < s.read && s.count > 0) {
          const n = s.count + s.read - s.write;
          if (ok.includes(n)) w.proof.set(n, (w.proof.get(n) ?? 0) + 1);
        }
        const proven = ok.find((n) => (w.proof.get(n) ?? 0) >= 6);
        if (proven !== undefined && w.lengths.length > 1) w.lengths = [proven];
        continue;
      }
      suspect = true;
      if (!learning && this.suspect >= 1 && !alarm) {
        const d = samples[samples.length - 1], off = mod(d.write - d.read - d.count, best);
        alarm = { kind: "queue", at, queue: w.queue, length: best, missing: off > best / 2 ? off - best : off, samples };
      }
    }
    if (suspect && this.suspect === 0 && !learning) this.event("suspect", "a rule is broken in every sample; checking again");
    this.suspect = suspect ? this.suspect + 1 : 0;
    if (!learning && this.polls % 60 === 0) this.event("ok", `poll ${this.polls}`);
    if (!learning && this.polls % 30 === 0) { await this.snapshot(); this.writeReport(); }
    return alarm;
  }

  private readonly early = new Map<WatchedQueue, QueueSample[]>();
  private learnQueue(w: WatchedQueue, samples: QueueSample[]): void { this.early.set(w, [...(this.early.get(w) ?? []), ...samples]); }
  private bestLength(w: WatchedQueue): number { return [...w.lengths].sort((a, b) => (w.proof.get(b) ?? 0) - (w.proof.get(a) ?? 0) || a - b)[0]; }

  /** Decide which rules this firmware really follows. A rule that never held is not used, unless it is off by a fixed amount. */
  private finishLearning(): Alarm | null {
    for (const w of this.queues) {
      const all = this.early.get(w) ?? [];
      const good = w.lengths.filter((n) => all.filter((s) => BugHunt.fits(s, n)).length >= all.length / 2);
      if (good.length) { w.lengths = good; continue; }
      const off = w.lengths.map((n) => ({ n, d: new Set(all.map((s) => mod(s.write - s.read - s.count, n))) }))
        .find((x) => x.d.size === 1 && all.every((s) => s.write < x.n && s.read < x.n));
      if (off) {
        const d = [...off.d][0];
        return { kind: "queue-already", at: now(), queue: w.queue, length: off.n, missing: d > off.n / 2 ? d - off.n : d,
          samples: all.slice(-ROUNDS).map((s) => ({ ...s, difference: mod(s.write - s.read, off.n) })) };
      }
      w.state = "not-used";
      this.event("note", `the queue at 0x${w.queue.buffer.toString(16)} does not follow the expected rule, so it is not watched`);
    }
    for (const l of this.life) {
      const v = l.values, n = v.length;
      l.alive = n >= 3 && v.every((x, i) => i === 0 || x !== v[i - 1]);
      l.steady = l.alive && l.width >= 2 && v.every((x, i) => i === 0 || x > v[i - 1]);
      l.rate = l.steady ? (v[n - 1] - v[0]) / Math.max(1, l.times[n - 1] - l.times[0]) : 0;
    }
    for (const w of this.tasks.values()) w.learned = w.looks >= 4 && w.changes >= w.looks - 1;
    // Every other stack still has its fill pattern at the end, and this one does not: it was used up before we came.
    const all = [...(this.os?.tasks.values() ?? [])].filter((t) => t.state !== "ended"), full = all.filter((t) => t.neverUsed === undefined);
    if (full.length && full.length * 2 < all.length) return { kind: "task-stack", at: now(), tasks: full, already: true };
    this.event("learned", `${this.queues.filter((w) => w.state === "watched").length} queues, ${this.life.filter((l) => l.alive).length} live counters`);
    return null;
  }

  private checkLife(slow: Buffer[], at: number, learning: boolean, afterFailure: boolean): Alarm | null {
    let steady = 0, fell = 0, mainAlive = 0, mainStill = 0, interruptsAlive = false, clock = false;
    const fallen: number[] = [];
    for (const l of this.life) {
      const x = this.pick(this.slow, slow, l), old = l.values[l.values.length - 1], dt = at - (l.times[l.times.length - 1] ?? at);
      if (!learning && old !== undefined) {
        if (l.steady) {
          steady++;
          const nearEnd = old + l.rate * dt * 3 >= 2 ** (8 * l.width);
          // After a restart it has counted from zero for no longer than since the last look.
          if (x < old && !nearEnd && x <= l.rate * (dt * 2 + 5000)) { fell++; fallen.push(l.address); }
        }
        l.still = x === old ? l.still + 1 : 0;
        if (l.alive) {
          if (l.where === "interrupt") { interruptsAlive ||= l.still === 0; clock ||= !!l.steady; }
          else { mainAlive++; if (l.still >= 5) mainStill++; }
        }
      }
      l.values.push(x); l.times.push(at);
      if (!learning && l.values.length > 4) { l.values.shift(); l.times.shift(); }
    }
    if (learning) return null;
    if (fell > 0 && fell * 2 >= steady) {
      // The board was off or unplugged a moment ago: that explains the restart.
      if (afterFailure) { this.event("note", "the chip restarted while it could not be read"); return null; }
      return { kind: "restart", at, counters: fallen };
    }
    // A clock that stands still: somebody switched the interrupts off and never on again.
    this.interruptsStill = clock && !interruptsAlive ? this.interruptsStill + 1 : 0;
    if (this.interruptsStill >= 5) return { kind: "interrupts-stopped", at, running: this.usualTask() };
    // With an RTOS there is no main program; checkTasks looks at each task instead.
    if (!this.os && mainAlive >= 2 && mainStill === mainAlive) return { kind: "main-stuck", at, interruptsAlive };
    return null;
  }

  /** The task whose stack is full, or nearly full while the record just below it was destroyed. */
  private findOverflow(): { task: Task; overwrote: string[] } | undefined {
    const all = [...(this.os?.tasks.values() ?? [])].filter((t) => t.state !== "ended"), empty = all.filter((t) => t.neverUsed === undefined);
    const found = all.map((task) => ({ task, overwrote: this.lost.filter((x) => x.tcb < task.stack && task.stack - x.tcb < 0x200).map((x) => x.name) }));
    return found.find((f) => f.overwrote.length > 0 && lowStack(f.task))
      ?? found.find(({ task: t }) => t.top < t.stack || (this.tasks.get(t.tcb)?.bad ?? 0) > 0 || (t.neverUsed ?? 99) < 32 || (t.neverUsed === undefined && empty.length * 2 < all.length))
      // The use of this stack cannot be measured, so this is only a hint for the report, never an alarm.
      ?? found.find((f) => f.overwrote.length > 0 && empty.length === all.length);
  }

  /** The task that was running in most of the last looks. */
  private usualTask(): string | undefined {
    const n = new Map<string, number>();
    for (const x of this.runningLately) n.set(x, (n.get(x) ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
  }

  /** When did these tasks last do something? */
  lastActive(tasks: Task[]): number { return Math.max(...tasks.map((t) => this.tasks.get(t.tcb)?.stillSince ?? this.started)); }

  private checkTasks(m: Memory, rounds: Buffer[][], at: number, learning: boolean): Alarm | null {
    const os = this.os;
    if (!os) return null;
    const current = new Set<number>();
    for (const b of rounds) for (const address of this.analysis.switchReads) {
      const v = this.pick(this.fast, b, { address, width: 4 }), t = os.tasks.get(v);
      if (t) { current.add(v); this.runningLately.push(t.name); }
    }
    if (this.runningLately.length > ROUNDS * 6) this.runningLately.splice(0, this.runningLately.length - ROUNDS * 6);

    const stopped: Task[] = [], stillMs = this.opts.stillMs ?? 30_000;
    for (const t of os.tasks.values()) {
      const w = this.tasks.get(t.tcb)!;
      if (!os.valid(m, t.tcb)) {
        // Deleted, or destroyed by something that wrote over it. The next full look decides.
        if (++w.gone === 2) { this.lost.push({ name: t.name, tcb: t.tcb }); this.lookNow = true; }
        if (w.gone === 2) this.event("note", `the record of task ${t.name} is gone: the task was deleted, or its memory was overwritten`);
        continue;
      }
      w.gone = 0;
      const top = t.top;
      os.refresh(m, t, this.analysis.tracer, false);
      if (t.state === "ended") continue;

      // 1. The end of the stack was reached.
      const below = t.top < t.stack, reached = os.guard(m, t) !== w.guard;
      w.bad = below || reached ? w.bad + 1 : 0;
      if (w.bad >= 2) return { kind: "task-stack", at, tasks: [t] };

      // 2. Is it still doing something? A record that was read halfway through a switch only looks busy, never still.
      const counters = this.life.filter((l) => l.alive && l.root !== undefined && (l.root & ~1) === this.analysis.taskStarts.find((s) => s.name === t.name)?.entry);
      const print = top === t.top ? os.fingerprint(m, t) : "", busy = current.has(t.tcb);
      w.looks++;
      if (print === "" || print !== w.print || busy || counters.some((l) => l.still === 0)) { if (w.print !== undefined) w.changes++; w.still = 0; w.stillSince = at; } else w.still++;
      w.print = print;
      const wasActive = w.learned ?? false;
      if (!learning && t.priority > 0 && (wasActive || counters.length > 0) && w.still >= 5 && at - w.stillSince >= stillMs) stopped.push(t);
    }

    // 3. A circle of tasks that wait for each other's mutex.
    const circle = os.deadlock(), key = circle ? circle.map((t) => `${t.tcb}:${this.tasks.get(t.tcb)!.print}`).sort().join("|") : "";
    const again = key !== "" && key === this.circle;
    this.circle = key;
    if (circle && again && circle.every((t) => this.tasks.get(t.tcb)!.still >= 1)) return { kind: "deadlock", at, tasks: circle, already: learning };

    if (stopped.length) {
      const starved = stopped.filter((t) => t.state === "ready");
      return starved.length ? { kind: "task-starved", at, tasks: starved, running: this.usualTask() } : { kind: "task-stopped", at, tasks: stopped, running: this.usualTask() };
    }
    return null;
  }

  private async captureNow(alarm: Alarm): Promise<void> {
    this.alarm = alarm; this.state = "capturing";
    this.event("alarm", alarm.kind + (alarm.queue ? ` count=0x${alarm.queue.count!.toString(16)} missing=${alarm.missing}` : ""));
    const c: Capture = this.capture = { files: [], notes: [], halted: false, objects: new Map() };
    const save = (name: string, data: Buffer | string) => { fs.writeFileSync(path.join(this.opts.dir, name), data); c.files.push(name); };
    const name = (r: Range, how: string) => `ram-${how}-${r.address.toString(16)}.bin`;
    const ram = this.opts.ram.filter((r) => r.size <= 4 * 1024 * 1024);
    this.writeReport(); // if the next step fails, the alarm itself is already on disk

    if (alarm.queue) {
      const more = await this.read();
      if (more) alarm.samples!.push(...more.rounds.map((b) => this.queueSample(alarm.queue!, b, alarm.length!, more.at)));
    }
    let images: Buffer[] | undefined;
    for (let i = 0; i < 3 && !images; i++) {
      const r = await this.probe.readBlocks(ram);
      if (r.ok) images = r.blocks; else { c.notes.push(`RAM: ${r.error.split("\n")[0]}`); await this.sleep(500); }
    }
    images?.forEach((b, i) => save(name(ram[i], "running"), b));
    if (images && ram.length === this.opts.ram.length) {
      this.look(images);
      this.overflow = this.findOverflow();
      // Which variable holds the address of the thing that a task waits for?
      for (const t of this.os?.tasks.values() ?? []) if (t.wait && !c.objects.has(t.wait.object)) images.forEach((b, i) => {
        for (let o = 0; o + 4 <= b.length && !c.objects.has(t.wait!.object); o += 4) if (b.readUInt32LE(o) === t.wait!.object) {
          const s = this.opts.symbols?.variable(ram[i].address + o);
          if (s) c.objects.set(t.wait!.object, s);
        }
      });
    }

    // The program counter, sampled by the chip's own debug hardware. Not every chip has it.
    const pcs = await this.probe.readMany([...Array(20)].map(() => ({ address: DWT_PCSR, size: 4 })));
    if (pcs.ok) {
      const seen = pcs.blocks.map((b) => b.readUInt32LE(0)).filter((x) => this.opts.code.some((s) => x >= s.address && x < s.address + s.data.length));
      if (seen.length) c.pcs = seen;
    }
    if (this.opts.haltOnCapture) {
      const h = await this.probe.captureHalted(ram);
      if (h.ok) {
        c.halted = true; c.registers = h.registers;
        save("registers.txt", h.registers);
        h.blocks.forEach((b, i) => save(name(ram[i], "halted"), b));
      } else c.notes.push(`halt: ${h.error.split("\n")[0]}`);
      if (h.runningAgain === false && alarm.kind !== "halted") c.notes.push("WARNING: the CPU may still be stopped. Call resume.");
    }
    if (images) {
      c.log = images.map((b, i) => rttText(b, ram[i].address)).find(Boolean);
      if (c.log) save("log.txt", c.log);
    }
    this.finish("found");
  }
}

/** The text that is still in the firmware's own RTT buffer. */
export function rttText(ram: Buffer, base: number): string | undefined {
  const at = ram.indexOf("SEGGER RTT\0");
  if (at < 0 || at + 48 > ram.length) return undefined;
  const p = ram.readUInt32LE(at + 28) - base, size = ram.readUInt32LE(at + 32), write = ram.readUInt32LE(at + 36);
  if (p < 0 || size < 2 || size > 0x40000 || p + size > ram.length || write >= size) return undefined;
  const b = Buffer.concat([ram.subarray(p + write, p + size), ram.subarray(p, p + write)]);
  const text = b.toString("latin1").replace(/\x1b\[[0-9;]*m/g, "").replace(/[^\x09\x0a\x0d\x20-\x7e]/g, "").replace(/\r/g, "").trim();
  return text.length > 3 ? text + "\n" : undefined;
}
