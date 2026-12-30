import type { Range } from "./hunt";

/**
 * Finds FreeRTOS tasks in a copy of RAM, without symbols.
 *
 * Every task record (TCB) holds two list items, and each has an "owner"
 * pointer back to the record itself. Two pointers to their own start, at a
 * fixed distance, do not appear in RAM by chance.
 */
export interface Memory { word(a: number): number | undefined; byte(a: number): number | undefined; }

export function memoryOf(blocks: { address: number; data: Buffer }[]): Memory {
  const at = (a: number, n: number) => blocks.find((b) => a >= b.address && a + n <= b.address + b.data.length);
  return {
    word(a) { const b = a & 3 ? undefined : at(a, 4); return b?.data.readUInt32LE(a - b.address); },
    byte(a) { return at(a, 1)?.data[a - at(a, 1)!.address]; },
  };
}

/** Offsets in the TCB and lists. `checked`: configUSE_LIST_DATA_INTEGRITY_CHECK_BYTES. */
interface Layout { owner1: number; list1: number; value1: number; owner2: number; list2: number; priority: number; stack: number; name: number; endValue: number; listSizes: number[]; }
const LAYOUTS: Layout[] = [
  { value1: 4, owner1: 16, list1: 20, owner2: 36, list2: 40, priority: 44, stack: 48, name: 52, endValue: 8, listSizes: [20, 28] },
  { value1: 8, owner1: 20, list1: 24, owner2: 48, list2: 52, priority: 60, stack: 64, name: 68, endValue: 16, listSizes: [32, 44] },
];
const FILL = 0xa5;
/** FreeRTOS itself treats a change in the last 16 bytes as an overflow. */
export const GUARD = 16;

export type WaitKind = "mutex" | "semaphore" | "queue data" | "queue space" | "other object";
export interface Wait { kind: WaitKind; object: number; holder?: number; }
export interface Task {
  tcb: number; name: string; priority: number;
  /** Lowest address of the stack, and its size when it could be found out. */
  stack: number; size?: number;
  /** Where the stack pointer was when the task last stopped running. */
  top: number;
  state: "ready" | "waiting" | "sleeping" | "ended";
  wait?: Wait;
  /** Where it stopped: the code address, and the functions that called it (approximate). */
  pc?: number; callers: number[];
  /** Bytes at the end of the stack that were never used, when FreeRTOS filled the stack at the start. */
  neverUsed?: number;
}

export interface CodeInfo {
  inCode(a: number): boolean;
  /** Is there a call instruction that returns to this address? */
  returnsFromCall(a: number): boolean;
}

export class FreeRtos {
  private constructor(readonly layout: Layout, readonly tasks: Map<number, Task>, private listSize: number, private ready0?: number) {}

  static find(ram: { address: number; data: Buffer }[], code: CodeInfo, hints: { size: Map<string, number>; readyLists?: number } = { size: new Map() }): FreeRtos | undefined {
    const m = memoryOf(ram);
    let best: FreeRtos | undefined;
    for (const layout of LAYOUTS) {
      const os = new FreeRtos(layout, new Map(), layout.listSizes[0], hints.readyLists);
      for (const r of ram) for (let a = r.address; a + layout.name + 4 <= r.address + r.data.length; a += 4) {
        if (r.data.readUInt32LE(a - r.address + layout.owner1) === a && os.valid(m, a)) os.add(m, a, hints.size);
      }
      if (os.tasks.size > (best?.tasks.size ?? 0)) best = os;
    }
    if (!best) return undefined;
    best.learnLists(m);
    for (const t of best.tasks.values()) best.refresh(m, t, code);
    return best;
  }

  /** Is there still a task record here? */
  valid(m: Memory, a: number): boolean {
    const l = this.layout;
    if (m.word(a + l.owner1) !== a || m.word(a + l.owner2) !== a) return false;
    const stack = m.word(a + l.stack), top = m.word(a), priority = m.word(a + l.priority);
    if (stack === undefined || top === undefined || stack & 3 || m.word(stack) === undefined || (priority ?? 9999) > 255) return false;
    // An overflow puts `top` below the stack, so it is not a condition. It must only be near.
    return Math.abs(top - stack) < 0x40000 && this.nameAt(m, a) !== undefined;
  }
  private nameAt(m: Memory, a: number): string | undefined {
    let s = "";
    for (let i = 0; i < 32; i++) {
      const c = m.byte(a + this.layout.name + i);
      if (c === 0) return s;
      if (c === undefined || c < 32 || c > 126) return undefined;
      s += String.fromCharCode(c);
    }
    return undefined;
  }
  private add(m: Memory, tcb: number, sizes: Map<string, number>): void {
    const stack = m.word(tcb + this.layout.stack)!, name = this.nameAt(m, tcb)!;
    this.tasks.set(tcb, { tcb, name: name || "(no name)", priority: m.word(tcb + this.layout.priority)!, stack, size: sizes.get(name) ?? heapBlock(m, stack), top: m.word(tcb)!, state: "sleeping", callers: [] });
  }

  /** The idle task has priority 0 and is always ready, so its list is ready list 0. */
  private learnLists(m: Memory): void {
    const l = this.layout, idle = [...this.tasks.values()].find((t) => /^IDLE/i.test(t.name) && t.priority === 0);
    this.ready0 ??= idle ? m.word(idle.tcb + l.list1) : undefined;
    // Lists lie behind each other: list 1 starts where list 0 ends.
    if (this.ready0 !== undefined) this.listSize = l.listSizes.find((n) => m.word(this.ready0! + n + l.endValue) === 0xffffffff && m.word(this.ready0! + 2 * n + l.endValue) === 0xffffffff) ?? this.listSize;
  }

  refresh(m: Memory, t: Task, code: CodeInfo, wholeStack = true): void {
    const l = this.layout, list = m.word(t.tcb + l.list1), event = m.word(t.tcb + l.list2);
    t.top = m.word(t.tcb) ?? t.top;
    t.priority = m.word(t.tcb + l.priority) ?? t.priority;
    t.wait = event ? this.waitOn(m, event) : undefined;
    const isReady = list !== undefined && this.ready0 !== undefined && list === this.ready0 + t.priority * this.listSize;
    t.state = isReady ? "ready" : event ? "waiting" : list ? "sleeping" : "ended";
    const c = savedContext(m, t, code);
    t.pc = c.pc; t.callers = c.callers;
    if (!wholeStack) return;
    let n = 0;
    while (m.byte(t.stack + n) === FILL) n++;
    t.neverUsed = n >= 4 ? n : undefined;
  }

  /** What a task waits for, from the address of the waiting list it is in. */
  private waitOn(m: Memory, list: number): Wait {
    const l = this.layout, L = this.listSize, isList = (a: number) => m.word(a + l.endValue) === 0xffffffff;
    for (const [queue, receiving] of [[list - 16 - L, true], [list - 16, false]] as const) {
      const n = m.word(queue + 16 + 2 * L), length = m.word(queue + 20 + 2 * L), item = m.word(queue + 24 + 2 * L);
      if (!isList(queue + 16) || !isList(queue + 16 + L) || n === undefined || !length || length > 65536 || n > length || item === undefined || item > 65536) continue;
      if (item === 0 && m.word(queue) === 0) return { kind: "mutex", object: queue, holder: m.word(queue + 8) || undefined };
      return { kind: item === 0 ? "semaphore" : receiving ? "queue data" : "queue space", object: queue };
    }
    return { kind: "other object", object: list };
  }

  /** Tasks that wait for each other in a circle. Nothing can end this. */
  deadlock(): Task[] | undefined {
    for (const start of this.tasks.values()) {
      const path: Task[] = [];
      let t: Task | undefined = start;
      while (t?.wait?.kind === "mutex" && t.wait.holder !== undefined && !path.includes(t)) { path.push(t); t = this.tasks.get(t.wait.holder); }
      if (t && t === start && path.length) return path;
    }
    return undefined;
  }

  /** Memory that shows what each task is doing: its record, the end of its stack, its saved registers, the object it waits for. */
  watchRanges(inRam: (a: number) => boolean): Range[] {
    const out: Range[] = [];
    const add = (address: number, size: number) => { address &= ~3; if (inRam(address >>> 0) && inRam((address >>> 0) + size - 1)) out.push({ address: address >>> 0, size }); };
    for (const t of this.tasks.values()) {
      add(t.tcb, this.layout.name + 32); add(t.stack, GUARD); add(t.top, 132);
      // While only the waiting list is known, the object that contains it starts up to 60 bytes earlier.
      if (t.wait) add(t.wait.kind === "other object" ? t.wait.object - 60 : t.wait.object, 60 + 16 + 2 * 44 + 12);
    }
    return out;
  }

  /** Changes whenever the task has done something. The same value for a long time means that it did not run. */
  fingerprint(m: Memory, t: Task): string {
    const l = this.layout, w: (number | undefined)[] = [m.word(t.tcb), m.word(t.tcb + l.value1), m.word(t.tcb + l.list1), m.word(t.tcb + l.list2)];
    for (let i = 0; i < 33; i++) w.push(m.word(t.top + 4 * i));
    return w.join();
  }
  /** The last bytes of the stack. Only an overflow, or nearly one, writes here. */
  guard(m: Memory, t: Task): string { return [0, 4, 8, 12].map((i) => (m.word(t.stack + i) ?? 0).toString(16)).join(); }
}

/** heap_4 and heap_5 keep the size of each block in front of it, with the top bit set while it is in use. */
function heapBlock(m: Memory, stack: number): number | undefined {
  const size = m.word(stack - 4), next = m.word(stack - 8);
  if (size === undefined || next !== 0 || !(size & 0x80000000)) return undefined;
  const n = (size & 0x7fffffff) - 8;
  return n >= 64 && n <= 0x40000 && n % 4 === 0 ? n : undefined;
}

/** The registers that were saved when the task stopped. The order depends on the core. */
function savedContext(m: Memory, t: Task, code: CodeInfo): { pc?: number; callers: number[] } {
  const isReturn = (w?: number) => w !== undefined && w >>> 8 === 0xffffff;
  const at: number[] = [];
  const lr = m.word(t.top + 32), v8 = m.word(t.top + 4);
  if (isReturn(lr)) at.push(36 + (lr! & 0x10 ? 0 : 64)); // Cortex-M4F, M7: r4-r11, lr, and s16-s31 when used
  if (isReturn(v8)) at.push(40);                         // Cortex-M23, M33: stack limit, lr, r4-r11
  at.push(32);                                           // Cortex-M0, M3
  for (const f of at) {
    const pc = m.word(t.top + f + 24), psr = m.word(t.top + f + 28);
    if (pc === undefined || psr === undefined || !(psr & (1 << 24)) || !code.inCode(pc & ~1)) continue;
    const callers: number[] = [];
    const end = t.size ? t.stack + t.size : t.top + f + 320;
    for (let a = t.top + f + 32; a < end && a < t.top + f + 512 && callers.length < 6; a += 4) {
      const w = m.word(a);
      if (w !== undefined && code.returnsFromCall(w) && callers[callers.length - 1] !== w) callers.push(w);
    }
    return { pc: pc & ~1, callers };
  }
  return { callers: [] };
}
