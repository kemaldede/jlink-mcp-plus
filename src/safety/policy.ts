import * as fs from "fs";

/**
 * Read-only by default.
 *
 * Every tool that can change the chip is refused until a person unlocks it,
 * and the unlock expires on its own. The point is that "please do not erase"
 * is an instruction to a model, and this is not: a locked server cannot erase.
 *
 * Two ways to unlock, both of them the user's:
 *  - the client shows the user a question (MCP elicitation) and they accept;
 *  - the user runs unlock.sh, which writes an expiry time to the unlock file.
 */
export const MAX_UNLOCK_MINUTES = 60;

export type ToolArgs = Record<string, unknown>;

/** J-Link Commander commands that cannot change the target's memory or flash. */
const READ_ONLY_JLINK = new Set([
  "mem", "mem8", "mem16", "mem32", "mem64", "regs", "rreg",
  "halt", "h", "go", "g", "ishalted", "ih", "sleep",
  "showhwstatus", "st", "showfwinfo", "f", "showemulist", "showconf",
  "readap", "readdp", "swospeed", "swostat", "?",
]);

/** GDB commands that only look at the target, or run and stop it. */
const READ_ONLY_GDB = new Set([
  "bt", "backtrace", "where", "info", "i", "print", "p", "inspect", "output", "x",
  "list", "l", "frame", "f", "up", "down", "ptype", "whatis", "disassemble", "display", "undisplay",
  "break", "b", "tbreak", "tb", "hbreak", "thbreak", "watch", "rwatch", "awatch",
  "delete", "d", "clear", "enable", "disable",
  "continue", "c", "step", "s", "next", "n", "stepi", "si", "nexti", "ni", "finish", "until", "u", "advance",
  "interrupt", "thread", "file", "symbol-file", "add-symbol-file", "directory", "help",
]);

const READ_ONLY_MONITOR = new Set(["halt", "go", "regs", "sleep"]);

/** Words that look like calls in an expression but are not. */
const NOT_A_CALL = new Set(["sizeof", "alignof", "_Alignof", "if", "void", "char", "short", "int", "long", "unsigned", "signed", "float", "double"]);

/** Returns why a raw J-Link command may change the target, or null if it cannot. */
export function jlinkCommandRisk(command: string): string | null {
  const word = command.trim().split(/[\s,]+/)[0]?.toLowerCase() ?? "";
  if (word === "") return null;
  if (/^license\s+show\s*$/i.test(command.trim())) return null;
  return READ_ONLY_JLINK.has(word) ? null : `"${word}" is not on the read-only list`;
}

/** Returns why a GDB command may change the target (or this PC), or null if it cannot. */
export function gdbCommandRisk(command: string): string | null {
  const text = command.trim();
  if (text === "") return null;
  const first = text.split(/\s+/)[0];
  const word = first.split("/")[0];

  if (word === "monitor" || word === "mon") {
    const sub = text.split(/\s+/)[1]?.toLowerCase() ?? "";
    return READ_ONLY_MONITOR.has(sub) ? null : `"monitor ${sub}" is not on the read-only list`;
  }
  if (!READ_ONLY_GDB.has(word)) return `"${word}" is not on the read-only list`;

  // `thread apply all monitor flash erase` hides one command inside another.
  if (/\bapply\b/.test(text)) return `"apply" can run any other command`;

  // Quoted text is data, not an expression.
  // The command word goes first: `p (int)(x)` is a cast, not a call to p().
  const expr = text.slice(first.length).replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'(?:[^'\\]|\\.)*'/g, "''");

  if (/\+\+|--/.test(expr)) return "it can change a variable (++ or --)";
  // Any `=` that is not part of ==, !=, <= or >=. The two-character shifts
  // (<<=, >>=) are assignments, so they are looked for first.
  if (/<<=|>>=/.test(expr) || /=/.test(expr.replace(/[=!<>]=/g, ""))) return "it contains an assignment (=)";

  // Evaluating f() in GDB runs f on the target.
  for (const m of expr.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (!NOT_A_CALL.has(m[1])) return `it can call the function ${m[1]}() on the chip`;
  }
  if (/\(\s*\*[^()]*\)\s*\(/.test(expr) || /\]\s*\(/.test(expr)) return "it can call a function through a pointer";
  return null;
}

export interface PolicyOptions {
  /** Start with changes allowed (JLINK_MCP_WRITES=allow). */
  alwaysAllow?: boolean;
  /** File holding an expiry time in seconds since 1970, written by unlock.sh. */
  unlockFile?: string;
  /** How the user can unlock without a dialog, shown in the refusal. */
  unlockHint?: string;
  now?: () => number;
}

export class SafetyPolicy {
  private until = 0;
  private readonly now: () => number;

  constructor(private readonly opts: PolicyOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
  }

  /** When the unlock ends (ms since 1970), or 0 when locked. */
  unlockedUntil(): number {
    const now = this.now();
    if (this.opts.alwaysAllow) return Number.POSITIVE_INFINITY;
    const until = Math.max(this.until, this.readUnlockFile(now));
    return until > now ? until : 0;
  }

  isUnlocked(): boolean { return this.unlockedUntil() > 0; }

  unlock(minutes: number): number {
    const m = Math.min(Math.max(minutes, 1), MAX_UNLOCK_MINUTES);
    this.until = this.now() + m * 60_000;
    return m;
  }

  lock(): { ok: boolean; detail: string } {
    this.until = 0;
    if (this.opts.unlockFile) {
      try { fs.rmSync(this.opts.unlockFile, { force: true }); } catch { /* reported below */ }
    }
    if (this.opts.alwaysAllow) {
      return { ok: false, detail: "Still unlocked: this server was started with JLINK_MCP_WRITES=allow." };
    }
    return this.isUnlocked()
      ? { ok: false, detail: `Still unlocked: could not remove ${this.opts.unlockFile}.` }
      : { ok: true, detail: "Locked. Tools that change the chip are blocked." };
  }

  describe(): string {
    const until = this.unlockedUntil();
    if (until === Number.POSITIVE_INFINITY) return "UNLOCKED permanently (JLINK_MCP_WRITES=allow)";
    if (until === 0) return "LOCKED (read-only): erase, flash and memory writes are blocked";
    return `UNLOCKED for ${Math.ceil((until - this.now()) / 60_000)} more minute(s)`;
  }

  manualUnlockHelp(): string {
    return "The user can unlock it by running this themselves:\n  " +
      (this.opts.unlockHint ?? "set JLINK_MCP_WRITES=allow and restart the server");
  }

  /** Why this call may change the chip, or null when it is read-only. */
  static risk(tool: string, args: ToolArgs, probeType = "jlink"): string | null {
    switch (tool) {
      case "erase": return "it erases the whole flash";
      case "erase_range": return "it erases part of the flash";
      case "flash": return "it replaces the firmware";
      case "write_memory": return "it writes to the chip's memory";
      case "rtt_send": return "it sends a command to the firmware";
      case "gdb_load": return args.flash === true ? "it replaces the firmware" : null;
      case "gdb_command": return gdbCommandRisk(String(args.command ?? ""));
      case "probe_command": {
        if (probeType !== "jlink") return "raw commands for this probe are not checked";
        const commands = Array.isArray(args.commands) ? args.commands : [];
        for (const c of commands) {
          const why = jlinkCommandRisk(String(c));
          if (why) return why;
        }
        return null;
      }
      default: return null;
    }
  }

  /** Text explaining a refusal, or null when the call may go ahead. */
  refuse(tool: string, args: ToolArgs, probeType?: string): string | null {
    const why = SafetyPolicy.risk(tool, args, probeType);
    if (!why || this.isUnlocked()) return null;
    return `BLOCKED: ${tool} was not run, because ${why} and this server is in read-only mode.\n` +
      `Nothing was sent to the chip.\n\n` +
      `If the user wants this change, call unlock_changes. It asks the user, not you.`;
  }

  private readUnlockFile(now: number): number {
    if (!this.opts.unlockFile) return 0;
    try {
      const until = Number(fs.readFileSync(this.opts.unlockFile, "utf8").trim()) * 1000;
      // An expiry further away than the maximum is a mistake or a forgotten
      // file. Treat it as locked rather than as unlocked for a year.
      return Number.isFinite(until) && until <= now + MAX_UNLOCK_MINUTES * 60_000 + 5_000 ? until : 0;
    } catch { return 0; }
  }
}

/**
 * Commands travel to JLinkExe and GDB as lines of text, so a line break inside
 * an argument is a second command that nothing has checked.
 */
export function lineBreakIn(value: unknown): boolean {
  if (typeof value === "string") return /[\r\n\0]/.test(value);
  if (Array.isArray(value)) return value.some(lineBreakIn);
  return false;
}
