import { CodeSegment, Fact, ThumbTracer, Value } from "./thumb";
import { Depth, MainStack, TaskStart, isRecursive, stackDepth, taskStarts } from "./stack";

/** A piece of code that touches a variable. */
export interface Site { pc: number; loadPc?: number; fn: number; where: Context; vector?: number; protected: boolean; }
/** interrupt: from an interrupt vector. main: from the reset vector. pointer: only found as a function pointer (a task, a callback). */
export type Context = "interrupt" | "main" | "pointer";

export interface SharedCounter {
  address: number; width: number;
  /** Interrupt code that changes it, and other code that reads, changes and writes it back. */
  interrupt: Site[]; other: Site[];
  /** Kind of change on each side, when it is a plain +n or -n. */
  interruptStep?: number; otherStep?: number;
  sure: boolean;
}
export interface Queue {
  buffer: number; elementSize: number;
  writeIndex: number; readIndex: number; indexWidth: number;
  count?: number; countWidth?: number;
  /** Possible lengths. The live chip decides which one is right. */
  lengths: number[];
  writer: Context; reader: Context;
}
export interface Activity {
  address: number; width: number; step: number; where: Context;
  /** The only task or callback that changes it. */
  root?: number;
}
export interface Analysis {
  vectorTable: number; initialSp: number; functions: number; truncated: boolean;
  counters: SharedCounter[]; queues: Queue[]; activity: Activity[];
  mainStack: MainStack; taskStarts: TaskStart[];
  /** Variables that the task switch (PendSV) reads. In FreeRTOS one of them points to the running task. */
  switchReads: number[];
}

/** The change a store makes to its own variable: a step, "other", or null if it is not a read-change-write. */
export function ownChange(address: number, v: Value | undefined): number | "other" | null {
  if (!v) return null;
  if (v.from) return v.from.includes(address) ? "other" : null;
  if (v.a !== address || v.sh) return null;
  const step = ((v.m !== undefined || v.mod !== undefined ? v.j ?? 0 : v.k) << 24) >> 24;
  const full = (v.m !== undefined || v.mod !== undefined ? v.j ?? 0 : v.k) | 0;
  // -1 in a byte appears as 0xff, in a word as 0xffffffff.
  const n = Math.abs(full) < 0x10000 ? full : step;
  return n === 0 ? (v.z ? "other" : null) : n;
}

export function analyzeFirmware(code: CodeSegment[], ram: { address: number; size: number }[], vectorTable: number, endOfVariables?: number): Analysis & { tracer: ThumbTracer } {
  const isRam = (a: number) => ram.some((r) => a >= r.address && a < r.address + r.size);
  const t = new ThumbTracer(code, isRam);
  const word = (i: number) => t.word(vectorTable + 4 * i);
  const initialSp = word(0) ?? 0, reset = word(1) ?? 0;
  if (!(reset & 1) || !t.inCode(reset)) throw new Error(`There is no valid vector table at 0x${vectorTable.toString(16)}.`);

  // The table ends where its entries stop looking like handlers.
  const handlers = new Map<number, number[]>();
  for (let i = 2; i < 512; i++) {
    const v = word(i);
    if (v === undefined || (v !== 0 && !((v & 1) && t.inCode(v)))) { if (i > 15) break; else continue; }
    if (v) { handlers.set(v, [...(handlers.get(v) ?? []), i]); t.firstCode = vectorTable + 4 * i + 3; }
  }
  const reach = (roots: string[]): Set<string> => {
    const seen = new Set<string>(), todo = [...roots];
    while (todo.length) { const k = todo.pop()!; if (seen.has(k)) continue; seen.add(k); todo.push(...t.nodes.get(k)!.calls); }
    return seen;
  };
  const where = new Map<string, { ctx: Context; vector?: number; root?: number }[]>();
  const mark = (keys: Set<string>, ctx: Context, vector?: number, root?: number) => { for (const k of keys) where.set(k, [...(where.get(k) ?? []), { ctx, vector, root }]); };

  const mainKey = t.trace(reset), interruptKeys: string[] = [];
  mark(reach([mainKey]), "main");
  for (const [fn, vectors] of handlers) {
    // PendSV, SysTick and device interrupts. The fault handlers say nothing about normal work,
    // and one handler for many vectors is the "unexpected interrupt" stub.
    const used = vectors.filter((v) => v >= 14);
    if (used.length > 0 && vectors.length <= 8) { const k = t.trace(fn); interruptKeys.push(k); mark(reach([k]), "interrupt", used[0]); }
  }
  // Tasks and callbacks are reached only through pointers.
  const tried = new Set<number>([...handlers.keys(), reset].map((x) => x & ~1));
  const entries = () => new Set([...t.nodes.values()].map((n) => n.entry));
  for (let round = 0; round < 4; round++) {
    const known = entries();
    const fresh = [...new Set([...t.nodes.values()].flatMap((n) => [...n.pointers]))].map((p) => p & ~1).filter((p) => !tried.has(p) && !known.has(p));
    if (!fresh.length) break;
    for (const p of fresh) { tried.add(p); mark(reach([t.trace(p)]), "pointer", undefined, p); }
  }

  // Gather the facts per variable and per side.
  interface Rmw { site: Site; address: number; width: number; step: number | "other"; exclusive: boolean; root?: number; }
  const rmws: Rmw[] = [], stores: { site: Site; address: number; width: number }[] = [];
  const indexed: { site: Site; f: Fact }[] = [], compares: { fn: number; f: Fact }[] = [];
  const seen = new Set<string>();
  for (const [key, node] of t.nodes) {
    for (const c of where.get(key) ?? []) {
      for (const f of node.facts) {
        const id = `${f.kind}|${f.pc}|${f.address}|${f.index ?? ""}|${c.ctx}|${c.vector ?? ""}|${f.masked}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const site: Site = { pc: f.pc, fn: node.entry, where: c.ctx, vector: c.vector, protected: f.masked };
        if (f.kind === "store") {
          const step = ownChange(f.address, f.value);
          if (step !== null) {
            const load = node.facts.filter((x) => x.kind === "load" && x.address === f.address && x.pc < f.pc).pop();
            rmws.push({ site: { ...site, loadPc: load?.pc }, address: f.address, width: f.width, step, exclusive: !!f.exclusive, root: c.root });
          }
          stores.push({ site, address: f.address, width: f.width });
        } else if (f.kind === "index-load" || f.kind === "index-store") indexed.push({ site, f });
        else if (f.kind === "compare") compares.push({ fn: node.entry, f });
      }
    }
  }

  // 1. A read-change-write outside the interrupt can lose what the interrupt wrote.
  const counters: SharedCounter[] = [];
  const oneStep = (xs: Rmw[]) => (new Set(xs.map((x) => x.step)).size === 1 && typeof xs[0].step === "number" ? xs[0].step : undefined);
  for (const address of [...new Set(rmws.map((r) => r.address))].sort((a, b) => a - b)) {
    const mine = rmws.filter((r) => r.address === address && !r.exclusive);
    const irq = mine.filter((r) => r.site.where === "interrupt");
    const interruptOnly = new Set(irq.map((r) => r.site.pc));
    const other = mine.filter((r) => r.site.where !== "interrupt" && !r.site.protected);
    if (irq.length === 0 || other.length === 0) continue;
    counters.push({
      address, width: mine[0].width, interrupt: irq.map((r) => r.site), other: other.map((r) => r.site),
      interruptStep: oneStep(irq), otherStep: oneStep(other),
      sure: other.some((r) => r.site.where === "main" && !interruptOnly.has(r.site.pc)),
    });
  }

  // 2. Queues: one side writes buffer[w++], the other reads buffer[r++].
  const queues: Queue[] = [];
  const steps = (a: number) => rmws.filter((r) => r.address === a);
  const upBy1 = (a: number) => steps(a).some((r) => r.step === 1);
  for (const buffer of [...new Set(indexed.map((x) => x.f.address))].sort((a, b) => a - b)) {
    const ins = indexed.filter((x) => x.f.address === buffer && x.f.kind === "index-store" && upBy1(x.f.index!));
    const outs = indexed.filter((x) => x.f.address === buffer && x.f.kind === "index-load" && upBy1(x.f.index!));
    const pairs = new Set(ins.flatMap((i) => outs.filter((o) => o.f.index !== i.f.index).map((o) => `${i.f.index}|${o.f.index}`)));
    for (const pair of pairs) {
      const [w, r] = pair.split("|").map(Number);
      const i = ins.find((x) => x.f.index === w)!, o = outs.find((x) => x.f.index === r)!;
      const inFns = new Set(ins.filter((x) => x.f.index === w).map((x) => x.site.fn)), outFns = new Set(outs.filter((x) => x.f.index === r).map((x) => x.site.fn));
      const up = rmws.filter((x) => x.step === 1 && inFns.has(x.site.fn) && x.address !== w && x.address !== r).map((x) => x.address);
      const down = rmws.filter((x) => x.step === -1 && outFns.has(x.site.fn)).map((x) => x.address);
      const both = [...new Set(up.filter((a) => down.includes(a)))];
      // With several counters, the one closest to the indexes belongs to this queue.
      const count = both.sort((a, b) => Math.abs(a - w) - Math.abs(b - w))[0];
      const lw = lengths(w, compares, rmws, t), lr = lengths(r, compares, rmws, t);
      const common = lw.filter((n) => lr.includes(n));
      queues.push({
        buffer, elementSize: i.f.width, writeIndex: w, readIndex: r, indexWidth: i.f.indexWidth ?? 1,
        count, countWidth: count === undefined ? undefined : rmws.find((x) => x.address === count)!.width,
        lengths: common.length ? common : [...new Set([...lw, ...lr])], writer: i.site.where, reader: o.site.where,
      });
    }
  }

  // 3. Counters that show that a part of the program is alive.
  const activity: Activity[] = [];
  for (const address of [...new Set(rmws.map((r) => r.address))]) {
    const mine = steps(address), sides = new Set(mine.map((r) => (r.site.where === "interrupt" ? "interrupt" : "main")));
    // The tick of an RTOS is counted in SysTick, and also when the scheduler catches up.
    const tick = mine.some((r) => r.site.vector === 15 && r.step === 1 && r.width === 4) && mine.every((r) => r.step === 1);
    if ((sides.size !== 1 && !tick) || !mine.some((r) => typeof r.step === "number")) continue;
    const step = mine.find((r) => typeof r.step === "number")!.step as number;
    const roots = new Set(mine.map((r) => r.root));
    activity.push({ address, width: mine[0].width, step, where: tick ? "interrupt" : mine[0].site.where, root: roots.size === 1 ? [...roots][0] : undefined });
  }

  // 4. Stacks.
  const memo = new Map<string, Depth>();
  const deepest = interruptKeys.map((k) => stackDepth(t, k, memo)).sort((x, y) => y.bytes - x.bytes)[0] ?? { bytes: 0, recursive: false, atLeast: false };
  const program = { ...stackDepth(t, mainKey, memo) };
  program.recursive ||= isRecursive(t, mainKey);
  // The start-up code clears the variables. The highest address it uses below the stack is their end.
  const used = [...t.nodes.values()].flatMap((n) => n.facts.filter((f) => f.kind !== "compare").map((f) => f.address + (f.width ?? 1))).filter((a) => a < initialSp);
  const fromStart = [...t.nodes.get(mainKey)!.ramConstants].filter((a) => a < initialSp);
  let limit = endOfVariables !== undefined && endOfVariables < initialSp ? endOfVariables : fromStart.length >= 2 ? Math.max(...fromStart) : undefined;
  if (limit !== undefined) limit = Math.max(limit, ...used);
  const starts = taskStarts(t, (a) => t.stringAt(a));
  const pendSv = word(14), switchReads = pendSv && pendSv & 1 && t.inCode(pendSv)
    ? [...new Set([...reach([t.trace(pendSv)])].flatMap((k) => t.nodes.get(k)!.facts.filter((f) => f.kind === "load" && f.width === 4).map((f) => f.address)))] : [];

  const result = { vectorTable, initialSp, functions: entries().size, truncated: t.truncated, counters, queues, activity,
    mainStack: { top: initialSp, limit, program, interrupt: deepest }, taskStarts: starts, switchReads };
  return Object.defineProperty(result, "tracer", { value: t, enumerable: false }) as Analysis & { tracer: ThumbTracer };

  function lengths(a: number, cmp: { fn: number; f: Fact }[], changes: Rmw[], tracer: ThumbTracer): number[] {
    const fns = new Set(changes.filter((x) => x.address === a).map((x) => x.site.fn));
    const out = new Set<number>();
    for (const c of cmp) {
      if (c.f.address !== a || !fns.has(c.fn)) continue;
      const n = c.f.limit!, k = c.f.cond;
      const hi = k === 8 || k === 9 || k === 12 || k === 13; // "n is still allowed"
      out.add(hi ? n + 1 : n);
      // Compared before the increment, the last index itself is the limit.
      if (!c.f.plus) out.add(hi ? n + 2 : n + 1);
    }
    for (const node of tracer.nodes.values()) for (const f of node.facts) {
      if (f.kind !== "store" || f.address !== a || f.value?.a !== a) continue;
      if (f.value.m !== undefined) out.add(f.value.m + 1);
      if (f.value.mod !== undefined) out.add(f.value.mod);
    }
    return [...out].filter((n) => n > 1 && n <= 65536).sort((x, y) => x - y);
  }
}
