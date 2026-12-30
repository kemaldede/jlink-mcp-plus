/**
 * Follows Thumb-2 machine code just far enough to answer one question: which
 * fixed RAM addresses does each piece of code read and write, and is a write a
 * changed copy of what was read before?
 *
 * It is not an emulator. A value it cannot follow becomes "unknown", and
 * unknown values produce no fact. So it can miss things; it should not invent
 * them.
 */

export interface CodeSegment { address: number; data: Buffer; }

/**
 * What is known about a register:
 *  - a number: only `k`
 *  - an address on the stack: `sp`, offset `k`
 *  - something made from RAM: (((M[a] + j) & m) % mod) << sh) + k
 *  - something made from RAM in another way: `from`
 */
export interface Value {
  k: number; a?: number; w?: number; j?: number; m?: number; mod?: number; sh?: number;
  /** Zero on some paths: the wrap-around of an index. */
  z?: boolean;
  sp?: boolean; from?: number[];
}

export interface Fact {
  kind: "load" | "store" | "index-load" | "index-store" | "compare";
  pc: number;
  /** load/store: the address. index-*: the start of the array. compare: the variable. */
  address: number;
  width: number;
  /** store: the value written. */
  value?: Value;
  /** index-*: the variable used as the index. */
  index?: number;
  indexWidth?: number;
  /** compare */
  limit?: number; cond?: number; plus?: number;
  /** Interrupts were known to be off here. */
  masked: boolean;
  /** Part of an exclusive (LDREX/STREX) pair. */
  exclusive?: boolean;
}

export interface FnNode { entry: number; facts: Fact[]; calls: Set<string>; exitMasked: boolean; pointers: Set<number>;
  /** Registers this function may change. Compilers use this to keep values in r0-r3 across a call. */
  changes: Set<number>;
  /** The four arguments, where they were known. */
  args: (number | undefined)[];
  /** Stack: bytes used by this function itself, and at each call. */
  own: number; callDepth: Map<string, number>;
  /** The stack pointer was lost, or a call went through an unknown pointer: the depth is a lower limit. */
  uncertain: boolean;
  /** RAM addresses taken from the constants behind the code. */
  ramConstants: Set<number>;
}

type Reg = Value | undefined;
interface State {
  r: Reg[]; slots: Map<number, Value>; masked: boolean;
  /** The last constant that something was compared with: the size of a jump table. */
  limit?: number;
}

const u32 = (n: number) => n >>> 0;
// Named types, so that "not a constant" does not mean "nothing" to the compiler.
interface Const extends Value { a?: undefined; }
interface Mem extends Value { a: number; }
const isConst = (v: Reg): v is Const => !!v && v.a === undefined && !v.sp && !v.from;
const isMem = (v: Reg): v is Mem => !!v && v.a !== undefined;
const num = (k: number): Value => ({ k: u32(k) });

function same(a: Reg, b: Reg): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.k === b.k && a.a === b.a && a.w === b.w && a.j === b.j && a.m === b.m && a.mod === b.mod && a.sh === b.sh &&
    !!a.z === !!b.z && !!a.sp === !!b.sp && (a.from?.join() ?? "") === (b.from?.join() ?? "");
}
/** What is still true when two paths meet. */
function meet(a: Reg, b: Reg): Reg {
  if (same(a, b)) return a;
  if (!a || !b) return undefined;
  // "increment, or zero": the wrap of a ring buffer index.
  if (isMem(a) && isConst(b) && b.k === 0) return { ...a, z: true };
  if (isMem(b) && isConst(a) && a.k === 0) return { ...b, z: true };
  if (isMem(a) && isMem(b) && same({ ...a, z: true }, { ...b, z: true })) return { ...a, z: true };
  return undefined;
}
const sources = (v: Reg): number[] => (v ? (v.a !== undefined ? [v.a] : v.from ?? []) : []);
/** The result of an operation that is not followed exactly. */
function mixed(...vs: Reg[]): Reg {
  const from = [...new Set(vs.flatMap(sources))].sort((x, y) => x - y).slice(0, 4);
  return from.length ? { k: 0, from } : undefined;
}

function add(a: Reg, b: Reg): Reg {
  if (isConst(a) && isConst(b)) return num(a.k + b.k);
  const [v, c] = isConst(b) ? [a, b] : [b, a];
  if (v && isConst(c)) return v.from ? v : { ...v, k: v.sp ? v.k + (c.k | 0) : u32(v.k + c.k) };
  return mixed(a, b);
}
const addK = (a: Reg, k: number): Reg => add(a, num(k));
function sub(a: Reg, b: Reg): Reg { return isConst(b) ? addK(a, -b.k) : mixed(a, b); }
function shl(a: Reg, n: number): Reg {
  if (n === 0) return a;
  if (isConst(a)) return num(a.k << n);
  if (isMem(a)) return { ...a, k: u32(a.k << n), sh: (a.sh ?? 0) + n };
  return mixed(a);
}
function and(a: Reg, b: Reg): Reg {
  if (isConst(a) && isConst(b)) return num(a.k & b.k);
  const [v, c] = isConst(b) ? [a, b] : [b, a];
  if (isMem(v) && isConst(c) && v.m === undefined && !v.sh && v.mod === undefined && c.k !== 0 && (c.k & (c.k + 1)) === 0) return { ...v, j: v.k, k: 0, m: c.k };
  return mixed(a, b);
}
function alu(op: string, a: Reg, b: Reg): Reg {
  if (op === "add") return add(a, b);
  if (op === "sub") return sub(a, b);
  if (op === "rsb") return isConst(a) && isConst(b) ? num(b.k - a.k) : mixed(a, b);
  if (op === "and") return and(a, b);
  if (isConst(a) && isConst(b)) {
    if (op === "orr") return num(a.k | b.k);
    if (op === "eor") return num(a.k ^ b.k);
    if (op === "bic") return num(a.k & ~b.k);
    if (op === "orn") return num(a.k | ~b.k);
  }
  return mixed(a, b);
}
function extend(v: Reg, bits: number): Reg {
  if (isConst(v)) return num(v.k & (bits === 8 ? 0xff : 0xffff));
  // The index of a ring buffer is small, so cutting it to its own width changes nothing.
  return v?.sp ? undefined : v;
}

/** ThumbExpandImm */
function expandImm(imm12: number): number {
  if (imm12 >> 10 === 0) {
    const b = imm12 & 0xff;
    switch ((imm12 >> 8) & 3) { case 0: return b; case 1: return b * 0x10001; case 2: return u32(b * 0x1000100); default: return u32(b * 0x1010101); }
  }
  const n = imm12 >> 7, b = 0x80 | (imm12 & 0x7f);
  return u32((b >>> n) | (b << (32 - n)));
}

export interface Limits { maxNodes?: number; maxSteps?: number; }

export class ThumbTracer {
  readonly nodes = new Map<string, FnNode>();
  /** Set when the analysis was cut short. */
  truncated = false;
  /** Nothing below this is a function: it is the vector table. */
  firstCode = 0;
  private steps = 0;
  private perFn = new Map<number, number>();
  private readonly active = new Set<string>();

  constructor(private readonly code: CodeSegment[], private readonly isRam: (a: number) => boolean, private readonly limits: Limits = {}) {}

  inCode(a: number): boolean { return this.code.some((s) => a >= s.address && a + 2 <= s.address + s.data.length); }
  private hw(a: number): number | undefined {
    const s = this.code.find((x) => a >= x.address && a + 2 <= x.address + x.data.length);
    return s ? s.data.readUInt16LE(a - s.address) : undefined;
  }
  word(a: number): number | undefined {
    const s = this.code.find((x) => a >= x.address && a + 4 <= x.address + x.data.length);
    return s ? s.data.readUInt32LE(a - s.address) : undefined;
  }

  /** Analyse a function for one set of known arguments. Returns its key. */
  trace(entry: number, args: Reg[] = [], masked = false): string {
    entry = u32(entry & ~1);
    let known = [0, 1, 2, 3].map((i) => (isConst(args[i]) ? args[i] : undefined));
    // A function called with very many different numbers is analysed once, without them.
    if ((this.perFn.get(entry) ?? 0) > 32) known = [undefined, undefined, undefined, undefined];
    const key = `${entry.toString(16)}|${known.map((v) => v?.k.toString(16) ?? "").join(",")}|${masked ? 1 : 0}`;
    if (this.nodes.has(key)) return key;
    const node: FnNode = { entry, facts: [], calls: new Set(), exitMasked: masked, pointers: new Set(), changes: new Set([0, 1, 2, 3, 12]),
      args: known.map((v) => v?.k), own: 0, callDepth: new Map(), uncertain: false, ramConstants: new Set() };
    const changes = new Set<number>();
    this.nodes.set(key, node);
    if (this.nodes.size > (this.limits.maxNodes ?? 30000) || this.active.size > 60) { this.truncated = true; return key; }
    this.perFn.set(entry, (this.perFn.get(entry) ?? 0) + 1);
    this.active.add(key);

    const start: State = { r: [...known, ...Array(12).fill(undefined)], slots: new Map(), masked };
    start.r[13] = { k: 0, sp: true };
    const at = new Map<number, State>([[entry, start]]);
    const it = new Map<number, number>();
    const exits: boolean[] = [];
    const work = [entry];
    const run = (pc: number, sink: FnNode | null) => {
      const s = at.get(pc)!;
      const st: State = { r: s.r.slice(), slots: new Map(s.slots), masked: s.masked, limit: s.limit };
      const out = this.step(pc, st, it, sink);
      for (const i of [0, 1, 2, 3, 12]) if (!same(s.r[i], out.st.r[i]) || out.wrote?.has(i)) changes.add(i);
      return out;
    };
    while (work.length) {
      const pc = work.pop()!;
      if (++this.steps > (this.limits.maxSteps ?? 6_000_000)) { this.truncated = true; break; }
      const out = run(pc, null);
      for (const n of out.next) {
        if (!this.inCode(n)) continue;
        const old = at.get(n);
        if (!old) { at.set(n, { r: out.st.r.slice(), slots: new Map(out.st.slots), masked: out.st.masked, limit: out.st.limit }); work.push(n); continue; }
        let changed = false;
        for (let i = 0; i < 15; i++) { const v = meet(old.r[i], out.st.r[i]); if (!same(v, old.r[i])) { old.r[i] = v; changed = true; } }
        for (const [k, v] of old.slots) {
          const w = meet(v, out.st.slots.get(k));
          if (!w) { old.slots.delete(k); changed = true; } else if (!same(w, v)) { old.slots.set(k, w); changed = true; }
        }
        if (old.masked && !out.st.masked) { old.masked = false; changed = true; }
        if (old.limit !== undefined && old.limit !== out.st.limit) { old.limit = undefined; changed = true; }
        if (changed) work.push(n);
      }
    }
    // Facts are taken only now, from states that no longer change.
    for (const pc of [...at.keys()].sort((x, y) => x - y)) {
      const out = run(pc, node), sp = out.st.r[13];
      if (sp?.sp) node.own = Math.max(node.own, -sp.k); else if (!out.exit) node.uncertain = true;
      if (out.exit) exits.push(out.st.masked);
    }
    if (exits.length) node.exitMasked = exits.every(Boolean);
    if (!this.truncated) node.changes = changes;
    this.active.delete(key);
    return key;
  }

  private step(pc: number, st: State, it: Map<number, number>, sink: FnNode | null): { next: number[]; st: State; exit?: boolean; wrote?: Set<number> } {
    const op = this.hw(pc)!, r = st.r, wrote = new Set<number>();
    const wide = (op >> 11) >= 0x1d;
    const size = wide ? 4 : 2, cond = it.get(pc);
    const after = pc + size;
    const set = (d: number, v: Reg) => { if (d === 15) return; wrote.add(d); r[d] = cond === undefined ? v : meet(r[d], v); };
    const go = (st2 = st) => ({ next: [after], st: st2, wrote });

    const load = (d: number, address: Reg, width: number, exclusive = false) => {
      let v: Reg;
      if (address?.sp) v = width === 4 ? st.slots.get(address.k) : undefined;
      else if (isConst(address)) {
        if (this.inCode(address.k)) v = width === 4 && address.k % 4 === 0 ? num(this.word(address.k) ?? 0) : undefined;
        else if (this.isRam(address.k)) {
          v = { k: 0, a: address.k, w: width };
          sink?.facts.push({ kind: "load", pc, address: address.k, width, masked: st.masked, exclusive });
        }
      } else if (isMem(address) && this.isRam(address.k)) {
        sink?.facts.push({ kind: "index-load", pc, address: address.k, width, index: address.a, indexWidth: address.w, masked: st.masked });
      }
      set(d, v);
      if (sink && isConst(v) && (v.k & 1) && v.k > this.firstCode && this.inCode(v.k)) sink.pointers.add(v.k);
      if (sink && isConst(v) && this.isRam(v.k)) sink.ramConstants.add(v.k);
    };
    const store = (value: Reg, address: Reg, width: number, exclusive = false) => {
      if (address?.sp) {
        for (let b = address.k - 3; b < address.k + width; b++) if (b !== address.k) st.slots.delete(b);
        if (width === 4 && value && cond === undefined) st.slots.set(address.k, value); else st.slots.delete(address.k);
      } else if (isConst(address)) {
        // Turning one interrupt off also protects what follows.
        if (address.k >= 0xe000e180 && address.k < 0xe000e1c0) st.masked = true;
        else if (address.k >= 0xe000e100 && address.k < 0xe000e140) st.masked = false;
        else if (this.isRam(address.k)) sink?.facts.push({ kind: "store", pc, address: address.k, width, value, masked: st.masked, exclusive });
      } else if (isMem(address) && this.isRam(address.k)) {
        sink?.facts.push({ kind: "index-store", pc, address: address.k, width, index: address.a, indexWidth: address.w, value, masked: st.masked });
      }
    };
    const compare = (a: Reg, b: Reg) => {
      st.limit = isConst(b) ? b.k : undefined;
      if (!sink || !isMem(a) || !isConst(b) || a.sh) return;
      sink.facts.push({ kind: "compare", pc, address: a.a!, width: a.w!, limit: b.k, plus: a.k | 0, cond: this.nextCondition(after), masked: st.masked });
    };
    const call = (target: Reg) => {
      let changes: Iterable<number> = [0, 1, 2, 3, 12];
      if (isConst(target) && this.inCode(target.k)) {
        const key = this.trace(target.k, r.slice(0, 4), st.masked);
        sink?.calls.add(key);
        this.noteDepth(sink, key, st);
        st.masked = this.nodes.get(key)!.exitMasked;
        changes = this.nodes.get(key)!.changes;
      }
      else if (sink) sink.uncertain = true;
      // The callee may change anything on our stack that it was given.
      for (let i = 0; i < 4; i++) { const v = r[i]; if (v?.sp) for (const k of [...st.slots.keys()]) if (k >= v.k) st.slots.delete(k); }
      if (sink) for (let i = 0; i < 4; i++) { const v = r[i]; if (isConst(v) && this.isFunctionPointer(v.k)) sink.pointers.add(v.k); }
      for (const i of changes) { r[i] = undefined; wrote.add(i); }
      r[14] = undefined;
    };
    const jump = (target: number, conditional: boolean) => {
      const ok = this.inCode(target);
      return { next: [...(ok ? [target] : []), ...(conditional ? [after] : [])], st };
    };

    if (!wide) {
      const rd = op & 7, rn = (op >> 3) & 7, rm = (op >> 6) & 7, imm5 = (op >> 6) & 31;
      switch (op >> 12) {
        case 0: case 1: {
          const t = (op >> 11) & 3;
          if (t === 0) set(rd, shl(r[rn], imm5));
          else if (t === 1) set(rd, isConst(r[rn]) ? num(imm5 ? r[rn]!.k >>> imm5 : 0) : mixed(r[rn]));
          else if (t === 2) set(rd, isConst(r[rn]) ? num((r[rn]!.k | 0) >> (imm5 || 31)) : mixed(r[rn]));
          else { const b = op & 0x400 ? num(rm) : r[rm]; set(rd, op & 0x200 ? sub(r[rn], b) : add(r[rn], b)); }
          return go();
        }
        case 2: case 3: {
          const d = (op >> 8) & 7, k = op & 0xff, t = (op >> 11) & 3;
          if (t === 0) set(d, num(k)); else if (t === 1) compare(r[d], num(k)); else set(d, addK(r[d], t === 2 ? k : -k));
          return go();
        }
        case 4: {
          if (op & 0x800) { load((op >> 8) & 7, num(((pc + 4) & ~3) + (op & 0xff) * 4), 4); return go(); }
          if (op & 0x400) {
            const d = (op & 7) | ((op >> 4) & 8), m = (op >> 3) & 15, t = (op >> 8) & 3;
            const vm = m === 15 ? num(pc + 4) : r[m];
            if (t === 3) {
              if (op & 0x80) { call(vm); return go(); }
              if (m === 14 || cond === undefined && !isConst(vm)) return { next: cond === undefined ? [] : [after], st, exit: true };
              return isConst(vm) ? this.tail(vm.k, st, sink, cond !== undefined ? [after] : []) : { next: [after], st, exit: true };
            }
            if (t === 1) compare(r[d], vm);
            else if (d === 15) return { next: [], st, exit: true };
            else set(d, t === 0 ? add(r[d], vm) : vm);
            return go();
          }
          const t = (op >> 6) & 15, a = r[rd], b = r[rn];
          if (t === 8 || t === 11) return go();
          if (t === 10) { compare(a, b); return go(); }
          const shift = (f: (x: number, n: number) => number) => (isConst(a) && isConst(b) ? num(f(a.k, b.k & 0xff)) : mixed(a, b));
          set(rd, t === 0 ? and(a, b) : t === 1 ? alu("eor", a, b) : t === 2 ? shift((x, n) => (n > 31 ? 0 : x << n)) : t === 3 ? shift((x, n) => (n > 31 ? 0 : x >>> n))
            : t === 9 ? alu("rsb", b, num(0)) : t === 12 ? alu("orr", a, b) : t === 13 ? (isConst(a) && isConst(b) ? num(Math.imul(a.k, b.k)) : mixed(a, b))
              : t === 14 ? alu("bic", a, b) : t === 15 ? (isConst(b) ? num(~b.k) : mixed(b)) : mixed(a, b));
          return go();
        }
        case 5: {
          const address = add(r[rn], r[rm]), t = (op >> 9) & 7;
          if (t < 3) store(r[rd], address, [4, 2, 1][t]); else load(rd, address, [1, 4, 2, 1, 2][t - 3]);
          return go();
        }
        case 6: case 7: case 8: {
          const w = op >> 12 === 6 ? 4 : op >> 12 === 7 ? 1 : 2, address = addK(r[rn], imm5 * w);
          if (op & 0x800) load(rd, address, w); else store(r[rd], address, w);
          return go();
        }
        case 9: {
          const d = (op >> 8) & 7, address = addK(r[13], (op & 0xff) * 4);
          if (op & 0x800) load(d, address, 4); else store(r[d], address, 4);
          return go();
        }
        case 10: set((op >> 8) & 7, op & 0x800 ? addK(r[13], (op & 0xff) * 4) : num(((pc + 4) & ~3) + (op & 0xff) * 4)); return go();
        case 11: {
          const sub8 = (op >> 8) & 15;
          if (sub8 === 0) { r[13] = addK(r[13], (op & 0x80 ? -1 : 1) * (op & 0x7f) * 4); return go(); }
          if (sub8 === 2) { set(rd, extend(r[rn], (op >> 6) & 1 ? 8 : 16)); return go(); }
          if ((sub8 & 5) === 1) return jump(pc + 4 + ((op & 0xf8) >> 2) + ((op & 0x200) >> 3), true); // cbz, cbnz
          if (sub8 === 4 || sub8 === 5) { this.push(st, (op & 0xff) | (op & 0x100 ? 0x4000 : 0)); return go(); }
          if (sub8 === 12 || sub8 === 13) { const toPc = !!(op & 0x100); this.pop(st, op & 0xff); return toPc ? { next: cond === undefined ? [] : [after], st, exit: true } : go(); }
          if (sub8 === 6 && (op & 0xe8) === 0x60) { st.masked = !!(op & 0x10); return go(); } // cpsie, cpsid
          if (sub8 === 10) { set(rd, mixed(r[rn])); return go(); }
          if (sub8 === 15 && (op & 15)) {
            const mask = op & 15, first = (op >> 4) & 15, n = 4 - Math.log2(mask & -mask);
            let p = after;
            for (let i = 0; i < n; i++) {
              const bit = i === 0 ? first & 1 : (mask >> (4 - i)) & 1;
              it.set(p, (first & 14) | bit);
              p += ((this.hw(p) ?? 0) >> 11) >= 0x1d ? 4 : 2;
            }
          }
          return go();
        }
        case 12: {
          const n = (op >> 8) & 7, list = op & 0xff;
          let address = r[n], w = 0;
          for (let i = 0; i < 8; i++) if (list & (1 << i)) { if (op & 0x800) { if (i !== n) load(i, address, 4); } else store(r[i], address, 4); address = addK(address, 4); w++; }
          if (!(op & 0x800) || !(list & (1 << n))) set(n, address); else r[n] = undefined;
          return go();
        }
        case 13: {
          const c = (op >> 8) & 15;
          if (c === 14) return { next: [], st };
          if (c === 15) { for (const i of [0, 1, 2, 3, 12]) r[i] = undefined; return go(); }
          return jump(pc + 4 + (((op & 0xff) << 24) >> 23), true);
        }
        case 14: return this.branch(pc + 4 + (((op & 0x7ff) << 21) >> 20), st, sink, cond !== undefined ? [after] : []);
      }
      return go();
    }

    // 32-bit instructions
    const op2 = this.hw(pc + 2);
    if (op2 === undefined) return { next: [], st };
    const rn = op & 15, rd = (op2 >> 8) & 15, rt = op2 >> 12, rm = op2 & 15;
    const src = (i: number): Reg => (i === 15 ? num((pc + 4) & ~3) : r[i]);

    if ((op & 0xf800) === 0xf000 && (op2 & 0x8000)) {
      const s = (op >> 10) & 1, j1 = (op2 >> 13) & 1, j2 = (op2 >> 11) & 1;
      if (op2 & 0x1000) {
        const off = ((s ? 0xff : 0) << 24) | ((j1 ^ s ? 0 : 1) << 23) | ((j2 ^ s ? 0 : 1) << 22) | ((op & 0x3ff) << 12) | ((op2 & 0x7ff) << 1);
        if (op2 & 0x4000) {
          const table = this.switchHelper(pc + 4 + off);
          if (table) {
            return { next: this.cases(after, table.width, (i) => {
              const word = this.word((after + i * table.width) & ~3);
              if (word === undefined) return undefined;
              const raw = word >>> (8 * ((after + i * table.width) & 3)), bits = 32 - 8 * table.width;
              return after + table.scale * (table.signed ? (raw << bits) >> bits : (raw << bits) >>> bits);
            }, st.limit), st, wrote: new Set([0, 1, 2, 3, 12]) };
          }
          call(num(pc + 4 + off)); return go();
        }
        return this.branch(pc + 4 + off, st, sink, cond !== undefined ? [after] : []);
      }
      if (op2 & 0x4000) { call(undefined); return go(); }
      if (((op >> 7) & 7) !== 7) {
        const off = ((s ? 0xfff : 0) << 20) | (j2 << 19) | (j1 << 18) | ((op & 0x3f) << 12) | ((op2 & 0x7ff) << 1);
        return jump(pc + 4 + off, true);
      }
      if ((op & 0xffe0) === 0xf380) { // msr
        const sys = op2 & 0xff, v = r[rn];
        if (sys === 16 || sys === 19) st.masked = isConst(v) && v.k !== 0;           // PRIMASK, FAULTMASK
        if (sys === 17 || sys === 18) st.masked = isConst(v) && (v.k & 0xff) !== 0;  // BASEPRI
      } else if ((op & 0xffe0) === 0xf3e0) set(rd, undefined); // mrs
      return go();
    }
    if ((op & 0xf800) === 0xf000) {
      const imm12 = ((op >> 10) & 1) << 11 | ((op2 >> 12) & 7) << 8 | (op2 & 0xff);
      if (op & 0x200) { // plain immediate
        const t = (op >> 4) & 31, imm16 = ((op & 15) << 12) | imm12;
        if (t === 0) set(rd, addK(src(rn), imm12));
        else if (t === 10) set(rd, addK(src(rn), -imm12));
        else if (t === 4) set(rd, num(imm16));
        else if (t === 12) set(rd, isConst(r[rd]) ? num((r[rd]!.k & 0xffff) | (imm16 << 16)) : undefined);
        else if (t === 28 && !(((op2 >> 12) & 7) << 2 | (op2 >> 6) & 3)) set(rd, and(r[rn], num(2 ** ((op2 & 31) + 1) - 1))); // ubfx from bit 0
        else set(rd, mixed(r[rn], t === 22 ? r[rd] : undefined));
        return go();
      }
      this.dataProcessing((op >> 5) & 15, !!(op & 0x10), rd, src(rn), num(expandImm(imm12)), rn, set, compare);
      return go();
    }
    if ((op & 0xfe00) === 0xea00) {
      const n = ((op2 >> 12) & 7) << 2 | (op2 >> 6) & 3, t = (op2 >> 4) & 3, v = r[rm];
      const b = t === 0 ? shl(v, n) : isConst(v) ? num(t === 1 ? (n ? v.k >>> n : 0) : t === 2 ? (v.k | 0) >> (n || 31) : n ? (v.k >>> n) | (v.k << (32 - n)) : 0) : mixed(v);
      this.dataProcessing((op >> 5) & 15, !!(op & 0x10), rd, r[rn], b, rn, set, compare);
      return go();
    }
    if ((op & 0xfe40) === 0xe800) { // ldm, stm
      const isLoad = !!(op & 0x10), before = ((op >> 7) & 3) === 2, wb = !!(op & 0x20);
      if (rn === 13 && wb) {
        if (!isLoad && before) { this.push(st, op2); return go(); }
        if (isLoad && !before) { this.pop(st, op2 & 0x5fff); return op2 & 0x8000 ? { next: cond === undefined ? [] : [after], st, exit: true } : go(); }
      }
      const count = [...Array(16).keys()].filter((i) => op2 & (1 << i));
      let address = before ? addK(r[rn], -4 * count.length) : r[rn];
      const base = address;
      for (const i of count) { if (isLoad) { if (i !== 15) load(i, address, 4); } else store(r[i], address, 4); address = addK(address, 4); }
      if (wb) r[rn] = before ? base : address;
      return op2 & 0x8000 && isLoad ? { next: [], st, exit: true } : go();
    }
    if ((op & 0xfe40) === 0xe840) {
      const imm = (op2 & 0xff) * 4, t = (op >> 7) & 3, isLoad = !!(op & 0x10);
      if (t === 1 && (op & 0x20) === 0 && isLoad && (op2 & 0xe0) === 0) { // tbb, tbh
        const table = rn === 15 ? pc + 4 : isConst(r[rn]) ? r[rn]!.k : undefined, w = op2 & 0x10 ? 2 : 1;
        return { next: table === undefined ? [] : this.cases(table, w, (i) => {
          const h = this.hw(table + (w === 2 ? 2 * i : i & ~1));
          return h === undefined ? undefined : pc + 4 + 2 * (w === 2 ? h : (h >> (8 * (i & 1))) & 0xff);
        }, st.limit), st };
      }
      if ((op & 0xff60) === 0xe840 && !(op & 0x80)) { // ldrex, strex
        if (isLoad) load(rt, addK(r[rn], imm), 4, true); else { store(r[rt], addK(r[rn], imm), 4, true); set(rd, undefined); }
        return go();
      }
      if ((op & 0xffe0) === 0xe8c0) { // ldrexb/h, strexb/h, lda, stl
        const w = [1, 2, 4, 4][(op2 >> 4) & 3], ex = ((op2 >> 6) & 1) === 1;
        if (isLoad) load(rt, r[rn], w, ex); else { store(r[rt], r[rn], w, ex); if (ex) set(rm, undefined); }
        return go();
      }
      const up = op & 0x80 ? 1 : -1, moved = addK(src(rn), up * imm), address = op & 0x100 ? moved : src(rn);
      if (isLoad) { load(rt, address, 4); load(rd, addK(address, 4), 4); } else { store(r[rt], address, 4); store(r[rd], addK(address, 4), 4); }
      if (op & 0x20) set(rn, moved);
      return go();
    }
    if ((op & 0xfe00) === 0xf800) { // single load, store
      const isLoad = !!(op & 0x10), w = [1, 2, 4, 4][(op >> 5) & 3];
      let address: Reg, back: Reg, wb = false;
      if (rn === 15) address = num(((pc + 4) & ~3) + (op & 0x80 ? 1 : -1) * (op2 & 0xfff));
      else if (op & 0x80) address = addK(r[rn], op2 & 0xfff);
      else if (op2 & 0x800) {
        const moved = addK(r[rn], (op2 & 0x200 ? 1 : -1) * (op2 & 0xff));
        address = op2 & 0x400 ? moved : r[rn]; wb = !!(op2 & 0x100); back = moved;
      } else address = add(r[rn], shl(r[rm], (op2 >> 4) & 3));
      if (isLoad) {
        if (rt === 15) {
          if (wb) set(rn, back);
          if (w !== 4) return go();
          // ldr pc, [table, x, lsl #2]: a switch.
          const table = !(op & 0x80) && !(op2 & 0x800) && isConst(r[rn]) ? r[rn]!.k : undefined;
          if (table !== undefined && this.inCode(table)) {
            return { next: this.cases(table, 4, (i) => { const v = this.word(table + 4 * i); return v !== undefined && v & 1 ? v & ~1 : undefined; }, st.limit), st };
          }
          return { next: [], st, exit: true };
        }
        load(rt, address, w);
      } else store(r[rt], address, w);
      if (wb) set(rn, back);
      return go();
    }
    if ((op & 0xff00) === 0xfa00) {
      const a = r[rn], b = r[rm];
      if ((op2 & 0xf0) === 0 && (op & 0x80) === 0) {
        const t = (op >> 5) & 3;
        set(rd, isConst(b) && t === 0 ? shl(a, b.k & 31) : isConst(a) && isConst(b) && t === 1 ? num(a.k >>> (b.k & 31)) : mixed(a, b));
      } else if ((op & 0xff80) === 0xfa00 && (op2 & 0x80)) { // uxth, uxtb, and uxtah, uxtab which also add
        const e = extend(b, ((op >> 5) & 3) === 0 ? 16 : 8);
        set(rd, rn === 15 ? e : add(a, e));
      }
      else set(rd, mixed(a, b));
      return go();
    }
    if ((op & 0xff80) === 0xfb00) { // mul, mla, mls
      const a = r[rn], b = r[rm], c = rt === 15 ? num(0) : r[rt], c1 = isConst(a) ? a : isConst(b) ? b : undefined;
      if (((op >> 4) & 7) === 0 && (op2 & 0xf0) === 0x10 && isMem(c) && c1 && !c.sh && c.m === undefined) set(rd, { ...c, j: c.k, k: 0, mod: c1.k }); // x - (x / n) * n
      else if (((op >> 4) & 7) === 0 && isConst(a) && isConst(b) && isConst(c)) set(rd, num((op2 & 0xf0) ? c.k - Math.imul(a.k, b.k) : c.k + Math.imul(a.k, b.k)));
      else set(rd, mixed(a, b, c));
      return go();
    }
    if ((op & 0xff80) === 0xfb80) { set(rd, mixed(r[rn], r[rm])); if ((op2 & 0xf0) !== 0xf0) set(rt, mixed(r[rn], r[rm])); return go(); }
    // Coprocessor and floating point: only moves to core registers matter here.
    if (op & 0x10 && (op & 0xef00) === 0xee00 && rt !== 15) set(rt, undefined);
    if ((op & 0xffe0) === 0xec40) { set(rt, undefined); set(rn, undefined); }
    if ((op & 0xee00) === 0xec00 && (op & 0x20) && rn !== 15 && (op & 0xffe0) !== 0xec40) {
      const n = (op2 & 0xff) * 4; r[rn] = addK(r[rn], op & 0x80 ? n : -n);
    }
    return go();
  }

  private dataProcessing(t: number, flags: boolean, rd: number, a: Reg, b: Reg, rn: number, set: (d: number, v: Reg) => void, compare: (a: Reg, b: Reg) => void): void {
    if (rd === 15 && flags) { if (t === 13) compare(a, b); return; }
    if (t === 2 && rn === 15) { set(rd, b); return; }
    if (t === 3 && rn === 15) { set(rd, isConst(b) ? num(~b.k) : mixed(b)); return; }
    set(rd, alu(({ 0: "and", 1: "bic", 2: "orr", 3: "orn", 4: "eor", 8: "add", 13: "sub", 14: "rsb" } as Record<number, string>)[t] ?? "other", a, b));
  }

  /**
   * Cortex-M0 has no table-branch instruction. GCC calls __gnu_thumb1_case_*,
   * which finds the table through its own return address.
   */
  private switchHelper(fn: number): { width: number; signed: boolean; scale: number } | undefined {
    const h = Array.from({ length: 9 }, (_, i) => this.hw(fn + 2 * i) ?? 0);
    if ((h[0] & 0xff00) !== 0xb400 || !h.slice(1, 3).some((x) => (x & 0xff78) === 0x4670)) return undefined; // push; mov rX, lr
    const kinds: Record<number, [number, boolean, number]> = { 0x5c00: [1, false, 2], 0x5600: [1, true, 2], 0x5a00: [2, false, 2], 0x5e00: [2, true, 2], 0x5800: [4, true, 1] };
    for (const x of h.slice(2)) { const k = kinds[x & 0xfe00]; if (k) return { width: k[0], signed: k[1], scale: k[2] }; }
    return undefined;
  }

  /** Targets of a jump table. Without a known size, the table ends where the first case begins. */
  private cases(table: number, width: number, target: (i: number) => number | undefined, last?: number): number[] {
    const count = last !== undefined && last < 1024 ? last + 1 : 1024;
    const out = new Set<number>();
    let end = Infinity;
    for (let i = 0; i < count && table + i * width < end; i++) {
      const to = target(i);
      if (to === undefined || !this.inCode(to) || Math.abs(to - table) > 0x20000) break;
      out.add(to);
      if (to > table) end = Math.min(end, to);
    }
    return [...out];
  }

  /** A jump out of the function is a call that does not come back. */
  private branch(target: number, st: State, sink: FnNode | null, rest: number[]): { next: number[]; st: State; exit?: boolean } {
    // Compilers do this only when the stack is back where it started.
    const sp = st.r[13], first = this.hw(target);
    const looksLikeEntry = first !== undefined && ((first & 0xfe00) === 0xb400 || (first === 0xe92d));
    if (sp?.sp && sp.k === 0 && looksLikeEntry) return this.tail(target, st, sink, rest);
    return { next: [...(this.inCode(target) ? [target] : []), ...rest], st };
  }
  private tail(target: number, st: State, sink: FnNode | null, rest: number[]): { next: number[]; st: State; exit?: boolean } {
    if (!this.inCode(target)) return { next: rest, st, exit: true };
    const key = this.trace(target, st.r.slice(0, 4), st.masked);
    sink?.calls.add(key);
    this.noteDepth(sink, key, st);
    return { next: rest, st: { ...st, masked: this.nodes.get(key)!.exitMasked }, exit: true };
  }
  private noteDepth(sink: FnNode | null, key: string, st: State): void {
    const sp = st.r[13];
    if (sink && sp?.sp) sink.callDepth.set(key, Math.max(sink.callDepth.get(key) ?? 0, -sp.k));
  }
  /** Could this number be the address of a function? Where flash starts at 0, small odd numbers look like addresses too. */
  /** Is there a call just before this return address? */
  returnsFromCall(v: number): boolean {
    const a = v & ~1;
    if (!(v & 1) || !this.inCode(a - 4) || !this.inCode(a)) return false;
    return ((this.hw(a - 4)! & 0xf800) === 0xf000 && (this.hw(a - 2)! & 0xd000) === 0xd000) || (this.hw(a - 2)! & 0xff87) === 0x4780;
  }
  stringAt(a: number): string | undefined {
    const s = this.code.find((x) => a >= x.address && a < x.address + x.data.length);
    if (!s) return undefined;
    const from = a - s.address, end = s.data.indexOf(0, from);
    if (end <= from || end - from > 40) return undefined;
    const text = s.data.toString("latin1", from, end);
    return /^[\x20-\x7e]+$/.test(text) ? text : undefined;
  }
  isFunctionPointer(v: number): boolean {
    if (!(v & 1) || !this.inCode(v)) return false;
    if (v >= 0x10000) return true;
    const h = this.hw(v & ~1)!;
    return v > this.firstCode && ((h & 0xfe00) === 0xb400 || h === 0xe92d);
  }
  private push(st: State, list: number): void {
    const regs = [...Array(16).keys()].filter((i) => list & (1 << i)), sp = st.r[13];
    if (!sp?.sp) { st.r[13] = undefined; return; }
    const base = sp.k - 4 * regs.length;
    regs.forEach((i, n) => { const v = st.r[i]; if (v) st.slots.set(base + 4 * n, v); else st.slots.delete(base + 4 * n); });
    st.r[13] = { k: base, sp: true };
  }
  private pop(st: State, list: number): void {
    const regs = [...Array(15).keys()].filter((i) => list & (1 << i)), sp = st.r[13];
    regs.forEach((i, n) => { st.r[i] = sp?.sp ? st.slots.get(sp.k + 4 * n) : undefined; });
    if (sp?.sp) st.r[13] = { k: sp.k + 4 * regs.length, sp: true };
  }
  /** The condition that uses the flags of a compare. */
  private nextCondition(pc: number): number | undefined {
    for (let i = 0; i < 4; i++) {
      const h = this.hw(pc);
      if (h === undefined) return undefined;
      if (h >> 12 === 13 && ((h >> 8) & 15) < 14) return (h >> 8) & 15;
      if ((h & 0xff00) === 0xbf00 && (h & 15)) return (h >> 4) & 15;
      if ((h & 0xf800) === 0xf000 && ((this.hw(pc + 2) ?? 0) & 0xd000) === 0x8000) return (h >> 6) & 15;
      pc += (h >> 11) >= 0x1d ? 4 : 2;
    }
    return undefined;
  }
}
