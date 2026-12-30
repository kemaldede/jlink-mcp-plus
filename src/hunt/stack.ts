import type { ThumbTracer } from "./thumb";

/** The most stack that a function and everything it calls can use, from its machine code. */
export interface Depth { bytes: number; /** Calls itself, so there is no limit. */ recursive: boolean; /** Calls through pointers, or code that could not be followed: it can be more. */ atLeast: boolean; }

export function stackDepth(t: ThumbTracer, key: string, memo = new Map<string, Depth>(), path = new Set<string>()): Depth {
  const known = memo.get(key);
  if (known) return known;
  if (path.has(key) || path.size > 200) return { bytes: 0, recursive: true, atLeast: false };
  const n = t.nodes.get(key)!;
  path.add(key);
  const out: Depth = { bytes: n.own, recursive: false, atLeast: n.uncertain };
  for (const c of n.calls) {
    const d = stackDepth(t, c, memo, path), at = n.callDepth.get(c);
    out.bytes = Math.max(out.bytes, (at ?? 0) + d.bytes);
    out.recursive ||= d.recursive; out.atLeast ||= d.atLeast || at === undefined;
  }
  path.delete(key);
  // A result found inside a loop of calls is only right for that path.
  if (!out.recursive) memo.set(key, out);
  return out;
}

/** The same function with different arguments is still the same function: recursion shows up as a repeated entry. */
export function isRecursive(t: ThumbTracer, key: string): boolean {
  const walk = (k: string, entries: number[], seen: Set<string>): boolean => {
    const n = t.nodes.get(k)!;
    if (entries.includes(n.entry)) return true;
    if (seen.has(k)) return false;
    seen.add(k);
    return [...n.calls].some((c) => walk(c, [...entries, n.entry], seen));
  };
  return walk(key, [], new Set());
}

export interface TaskStart { name: string; entry: number; stackBytes: number; depth: Depth; }

/** xTaskCreate(function, "name", stack words, ...): recognised by its arguments. */
export function taskStarts(t: ThumbTracer, stringAt: (a: number) => string | undefined): TaskStart[] {
  const out = new Map<string, TaskStart>();
  for (const n of [...t.nodes.values()]) {
    const [fn, name, words] = n.args;
    if (fn === undefined || name === undefined || words === undefined || !(fn & 1) || fn <= t.firstCode || !t.inCode(fn) || words < 16 || words > 0x8000) continue;
    const text = stringAt(name);
    if (!text) continue;
    const key = t.trace(fn), depth = stackDepth(t, key);
    out.set(text, { name: text, entry: fn & ~1, stackBytes: words * 4, depth: { ...depth, recursive: depth.recursive || isRecursive(t, key) } });
  }
  return [...out.values()];
}

export interface MainStack {
  top: number; /** First address after the program's variables, when it could be found. */ limit?: number;
  program: Depth; interrupt: Depth;
}
