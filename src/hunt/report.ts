import type { Alarm, BugHunt } from "./hunt";
import type { SharedCounter, Site } from "./analyze";
import type { Depth } from "./stack";
import type { Task } from "./freertos";

const hex = (n: number) => `0x${(n >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
const two = (n: number) => String(n).padStart(2, "0");
export function localTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}
export function duration(ms: number): string {
  const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${m} min` : m ? `${m} min ${s % 60} s` : `${s} s`;
}

/** ARM's own meaning of the fault bits, for the ones that name a cause. */
const FAULT_BITS: [number, string][] = [
  [1 << 0, "code was run from a forbidden address"],
  [1 << 1, "data was accessed at a forbidden address"],
  [1 << 8, "a bus error happened while fetching code"],
  [1 << 9, "an invalid address was read or written"],
  [1 << 10, "an invalid address was written (the write was delayed, so the exact place is not known)"],
  [1 << 12, "the stack could not be written on interrupt entry; the stack may have overflowed"],
  [1 << 16, "an undefined instruction was run"],
  [1 << 17, "a jump went to an invalid address (a damaged function pointer)"],
  [1 << 24, "memory was accessed at an unaligned address"],
  [1 << 25, "a division by zero happened"],
];
const VECTORS: Record<number, string> = { 2: "NMI", 3: "HardFault", 4: "MemManage", 5: "BusFault", 6: "UsageFault", 11: "SVC", 14: "PendSV", 15: "SysTick" };

/** Less than this is little room: one more nested call, or one interrupt, can need it. */
export const lowStack = (t: Task) => t.neverUsed !== undefined && t.neverUsed < Math.max(64, (t.size ?? 0) * 0.1);

export function reportText(h: BugHunt): string {
  const sy = h.opts.symbols, an = h.analysis, a = h.alarm;
  const variable = (x: number) => (sy?.variable(x) ? `\`${sy.variable(x)}\` (${hex(x)})` : `\`${hex(x)}\``);
  const at = (pc: number) => (sy?.fn(pc) ? `\`${sy.fn(pc)}\` (${hex(pc)})` : `\`${hex(pc)}\``);
  const vector = (v?: number) => (v === undefined ? "?" : v >= 16 ? `IRQ ${v - 16}` : VECTORS[v] ?? `${v}`);
  const who = (s: Site) => (s.where === "interrupt" ? `interrupt (${vector(s.vector)})` : s.where === "main" ? "main program" : "task or callback");
  const start = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const L: string[] = [];
  const p = (...x: string[]) => L.push(...x);
  const end = h.ended ?? Date.now();
  const names = (t: Task[]) => t.map((x) => `\`${x.name}\``).join(", ");
  const object = (x: number) => { const n = h.capture?.objects.get(x); return n ? `\`${n}\` (${hex(x)})` : `\`${hex(x)}\``; };
  const waits = (t: Task) => (t.wait ? `${t.wait.kind} ${object(t.wait.object)}${t.wait.holder !== undefined ? `, held by \`${h.os?.tasks.get(t.wait.holder)?.name ?? hex(t.wait.holder)}\`` : ""}` : t.state === "sleeping" ? "time, or a notification" : "");

  p(`# Bug hunt report: ${h.opts.device}`, "", `Started: ${localTime(h.started)}. Duration: ${duration(end - h.started)}. Checks: ${h.polls}. Failed reads: ${h.failures}.`, "");

  p("## Result", "");
  if (a) p(...headline(a));
  else if (h.state === "learning") p("The tool is learning how the healthy board behaves. Nothing has been caught yet.");
  else if (h.active) p("The watch is running. Nothing has been caught yet.");
  else if (h.state === "failed") p("**The watch ended early.** The board could not be read for a long time, or an internal error happened. This does not mean that the board is healthy.");
  else p("None of the watched rules was broken in this time. This does not prove that there is no bug: it may not have happened yet, or it may be of a kind that this tool does not watch.");
  p("");
  if (a) { p(...evidence(a)); p(...cause(a)); }

  tasks();
  stacks();

  const risky = [...an.counters].sort((x, y) => rank(y) - rank(x));
  p("## Risky places found in the code", "");
  if (risky.length === 0) p("No shared variable that an interrupt and other code both change without protection was found.", "");
  else {
    p("Both an interrupt and other code change these variables. If the interrupt comes at exactly the wrong moment, one change can be lost. \"High\" rows are plain counters; for \"check\" rows the code may be protected in another way." +
      (h.os ? " A \"check\" row that is changed by SysTick is often FreeRTOS itself, which protects it by pausing the scheduler." : ""), "",
      "| Variable | Changed by interrupt | Changed without protection by | Risk |", "|---|---|---|---|");
    for (const c of risky) {
      const i = c.interrupt[0], o = c.other[0], more = new Set(c.other.map((x) => x.pc)).size - 1;
      p(`| ${variable(c.address)} | ${vector(i.vector)}: ${at(i.pc)} | ${who(o)}: ${at(o.pc)}${more > 0 ? ` +${more}` : ""} | ${rank(c) >= 3 ? "high" : "check"} |`);
    }
    p("");
  }

  p("## Memory map", "", "The tool found these addresses by itself, from the firmware on the board.", "", "| Address | Size | What |", "|---|---|---|");
  an.queues.forEach((q, i) => {
    const w = h.queues.find((x) => x.queue === q), n = w?.lengths ?? q.lengths, T = `Queue ${i + 1}`;
    const state = !w ? "not watched: no count found" : w.state === "not-used" ? "not watched: does not follow the rule" : "watched";
    p(`| ${variable(q.buffer)} | ${n.map((x) => x * q.elementSize).join(" or ")} | ${T}: data (${state}) |`,
      `| ${variable(q.writeIndex)} | ${q.indexWidth} | ${T}: write index |`, `| ${variable(q.readIndex)} | ${q.indexWidth} | ${T}: read index |`);
    if (q.count !== undefined) p(`| ${variable(q.count)} | ${q.countWidth} | ${T}: number of waiting elements |`);
  });
  for (const t of h.os?.tasks.values() ?? []) p(`| \`${hex(t.stack)}\` | ${t.size ?? "?"} | Stack of task \`${t.name}\` |`, `| \`${hex(t.tcb)}\` | | Record (TCB) of task \`${t.name}\` |`);
  p(`| \`${hex(an.initialSp)}\` | | Start of the main stack |`, `| \`${hex(an.vectorTable)}\` | | Vector table |`, "");

  p("## Limits of this report", "",
    `- The tool watches queue counts, processor faults, restarts, a CPU stuck in an interrupt, interrupts that stop, and a stopped main program${h.os ? ", and in FreeRTOS also task stacks, deadlocks and tasks that stop" : ""}. It cannot see errors such as a wrong calculation, a wrong setting or an electrical problem.`,
    "- The addresses come from the machine code and from RAM. Some variables that are only reached through pointers may have been missed.",
    "- A short error that corrects itself between two checks can be missed.");
  if (h.os) p("- Two tasks that damage the same variable are not detected.", "- A task that waits without doing anything visible in its own memory cannot be recognised as stopped.");
  if (an.truncated) p("- The firmware is very large, so only part of the code was analysed.");
  if (!sy) p("- There are no variable or function names, because no ELF file that matches the board was given.");
  p("", "## Files", "", ...["analysis.json", "events.log", ...(h.capture?.files ?? [])].map((f) => `- \`${f}\``), "");
  return L.join("\n");

  function rank(c: SharedCounter): number { return (c.sure ? 1 : 0) + (typeof c.interruptStep === "number" && typeof c.otherStep === "number" ? 2 : 0); }
  function race(address?: number) { return an.counters.find((c) => c.address === address); }
  function depth(d: Depth): string { return d.recursive ? `at least ${d.bytes} bytes (it calls itself, so there is no fixed limit)` : `${d.atLeast ? "at least " : ""}${d.bytes} bytes`; }

  function tasks(): void {
    if (!h.os) return;
    p("## FreeRTOS tasks", "", "| Task | Priority | State | Waits for | Stack size | Never used | Calculated need |", "|---|---|---|---|---|---|---|");
    for (const t of [...h.os.tasks.values()].sort((x, y) => y.priority - x.priority)) {
      const s = an.taskStarts.find((x) => x.name === t.name);
      p(`| \`${t.name}\` | ${t.priority} | ${t.state} | ${waits(t)} | ${t.size ?? "?"} | ${t.neverUsed === undefined ? "?" : `${t.neverUsed}${lowStack(t) ? " **(low)**" : ""}`} | ${s ? (s.depth.recursive ? "no limit" : `${s.depth.atLeast ? "≥ " : ""}${s.depth.bytes}`) : "?"} |`);
    }
    const filled = [...h.os.tasks.values()].some((t) => t.neverUsed !== undefined);
    p("", "Sizes are in bytes. \"Never used\" is the smallest free space since the board started." +
      (filled ? "" : " It is unknown here, because this firmware does not fill its stacks at the start. Setting `configCHECK_FOR_STACK_OVERFLOW` to 2 in FreeRTOSConfig.h turns that on.") +
      " \"Calculated need\" is the deepest chain of calls in the machine code. Saving the registers takes up to 204 bytes more.", "");
    if (h.heap) p(`FreeRTOS heap: ${h.heap.free} bytes free now, ${h.heap.lowest} at the lowest point${h.heap.lowest < 256 ? " **(almost used up)**" : ""}.`, "");
  }

  function stacks(): void {
    const s = an.mainStack, room = s.limit === undefined ? undefined : s.top - s.limit, need = s.program.bytes + s.interrupt.bytes + 104;
    p("## Main stack", "",
      `- Room: ${room === undefined ? "unknown, because the end of the variables was not found" : `${room} bytes, from ${hex(s.limit!)} to ${hex(s.top)}`}.`,
      `- Deepest chain of calls in the main program: ${depth(s.program)}.`, `- Deepest interrupt: ${depth(s.interrupt)}.`);
    if (room !== undefined) {
      const sure = !s.program.recursive && !s.interrupt.recursive;
      p(need > room ? `- **Risk: together with the saved registers they need about ${need} bytes, more than there is room for.**`
        : `- Together with the saved registers they need about ${need} bytes${sure ? ", which fits" : " or more"}. Each further interrupt that interrupts another one needs more.`);
    }
    if (h.mainStack && h.mainStack.seen > 0) {
      const left = h.mainStack.size - h.mainStack.seen;
      p(`- While watching, memory changed down to ${h.mainStack.seen} bytes below the start${left < 32 && !h.os ? ". **This is next to the variables: the stack may have run into them.** A heap in the same area can also cause this" : ""}.`);
    }
    p("");
  }

  function headline(x: Alarm): string[] {
    const many = Math.abs(x.missing ?? 0), t = x.tasks?.[0];
    const text = ((): string => {
      switch (x.kind) {
        case "queue": case "queue-already": {
          const s = x.samples![x.samples!.length - 1];
          return `**The count of a data queue is ${many} too ${x.missing! > 0 ? "low" : "high"}.** The count says ${s.count}, but ${s.difference} element(s) are in the queue. ` +
            `${x.kind === "queue-already" ? "It was already like this when the tool first looked." : "The count was right when the watch began."} Count: ${variable(x.queue!.count!)}.`;
        }
        case "halted": return "**The CPU stopped.** The firmware reached a stop instruction (BKPT, assert), or another program stopped it.";
        case "lockup": return "**The CPU is in LOCKUP.** A second fault happened while the first was being handled.";
        case "fault": return "**The CPU recorded a fault.**";
        case "in-fault-handler": return `**The firmware crashed.** The CPU is inside the ${vector(x.vector)} handler.`;
        case "interrupt-storm": return `**The CPU does not get out of interrupt ${vector(x.vector)}.** The main program runs very little, or not at all.`;
        case "restart": return "**The chip restarted by itself.** Counters that always go up started again from zero.";
        case "main-stuck": return `**The main program stopped.** ${x.interruptsAlive ? "Interrupts are still running." : "The interrupt counters also seem to have stopped."}`;
        case "interrupts-stopped": return `**The interrupts stopped, and the clock of the firmware stands still.** The CPU itself is not halted.${x.running ? ` The task that was running: \`${x.running}\`.` : ""}`;
        case "task-stack": if (x.overwrote?.length) return `**The stack of task ${names(x.tasks!)} overflowed.** The record of task ${x.overwrote.map((n) => `\`${n}\``).join(", ")} lies just below this stack and was destroyed. Only ${t!.neverUsed} of the ${t!.size ?? "?"} bytes of the stack were never written.`;
          return `**The stack of task ${names(x.tasks!)} is full.** ${t!.top < t!.stack ? `The stack pointer was ${t!.stack - t!.top} bytes below the end of the stack.` : "Its last 16 bytes were written, which FreeRTOS itself counts as an overflow."}${x.already ? " It was already like this when the tool first looked." : ""}`;
        case "deadlock": return `**Deadlock: ${x.tasks!.length === 1 ? `task ${names(x.tasks!)} waits for a mutex that it holds itself` : `tasks ${names(x.tasks!)} wait for each other`}.** None of them can ever continue.${x.already ? " It was already like this when the tool first looked." : ""}`;
        case "task-stopped": return `**Task ${names(x.tasks!)} stopped working.** It was active when the watch began, and has done nothing since ${localTime(h.lastActive(x.tasks!))}.`;
        case "task-starved": return `**Task ${names(x.tasks!)} is ready to run, but never gets the CPU.** ${x.running ? `Task \`${x.running}\` is running all the time.` : ""}`;
      }
    })();
    return [text, "", `Caught at: ${localTime(x.at)}, ${duration(x.at - h.started)} after the start of the watch.`];
  }

  function evidence(x: Alarm): string[] {
    const out = ["## Evidence", ""], c = h.capture;
    if (x.samples && x.queue) {
      out.push(`Rule: \`(write index - read index) mod ${x.length} = count\`. It is broken in every one of these samples:`, "", "| Count | Write index | Read index | Really waiting |", "|---|---|---|---|",
        ...x.samples.slice(-10).map((s) => `| ${s.count} | ${s.write} | ${s.read} | ${s.difference} |`), "");
    }
    for (const t of x.tasks ?? []) {
      out.push(`- Task \`${t.name}\` (priority ${t.priority}): ${t.state}${waits(t) && t.state !== "ready" ? `, waits for ${waits(t)}` : ""}.`);
      if (t.pc !== undefined && !(x.kind === "task-starved" && t.state !== "ready")) out.push(`  It stopped in ${at(t.pc)}${t.callers.length ? `, called from ${t.callers.slice(0, 4).map((k) => at(k & ~1)).join(", then ")} (approximate)` : ""}.`);
    }
    if (x.tasks?.length) out.push("");
    if (x.cfsr || x.hfsr) out.push(`CFSR = ${hex(x.cfsr ?? 0)}, HFSR = ${hex(x.hfsr ?? 0)}`, "", ...FAULT_BITS.filter(([b]) => (x.cfsr ?? 0) & b).map(([, s]) => `- ${s}`), "");
    if (x.counters?.length) out.push(`Counters that started again: ${x.counters.slice(0, 6).map(variable).join(", ")}`, "");
    if (c?.pcs?.length) {
      const n = new Map<string, number>();
      for (const pc of c.pcs) { const k = sy?.fn(pc) ?? hex(pc); n.set(k, (n.get(k) ?? 0) + 1); }
      out.push(`Code addresses seen without stopping the CPU: ${[...n].sort((q, r) => r[1] - q[1]).slice(0, 8).map(([k, v]) => `\`${k}\` ×${v}`).join(", ")}`, "");
    }
    if (c?.registers) out.push("The CPU was stopped for a moment and its registers were saved:", "", "```", c.registers.trim(), "```", "");
    else if (c && x.kind !== "halted") out.push("The CPU was never stopped, so there are no register values.", "");
    if (c?.log) out.push("Last lines of the firmware's own log. They can be old if no program was reading the log:", "", "```", ...c.log.trim().split("\n").slice(-15), "```", "");
    for (const n of c?.notes ?? []) out.push(`- ${n}`);
    if (c?.notes.length) out.push("");
    return out;
  }

  function cause(x: Alarm): string[] {
    const out = ["## Likely cause and fix", ""], c = race(x.queue?.count);
    if (x.queue && c) {
      const i = c.interrupt[0], o = c.other[0], up = (c.interruptStep ?? 1) > 0, n = c.interruptStep ?? 1;
      return [...out, "Two sides change the count, and the change is not protected:", "",
        `1. ${start(who(o))} reads the count: ${at(o.loadPc ?? o.pc)}.`,
        `2. At that exact moment the ${who(i)} comes and ${n > 0 ? `adds ${n}` : `subtracts ${-n}`}: ${at(i.pc)}.`,
        `3. ${start(who(o))} writes the result it calculated from the old value: ${at(o.pc)}. The interrupt's change is lost.`, "",
        // The direction is a test of the explanation, so say when it does not fit.
        (x.missing! > 0) === up
          ? "A change lost in this way moves the count in exactly the direction that was seen. The moment itself was not seen, so the cause is very likely, not certain."
          : "Note: such a loss would move the count in the other direction. So the real cause may be something else.", "",
        "**Fix:** switch interrupts off for a moment while the count changes:", "",
        "```c", "uint32_t old = __get_PRIMASK();", "__disable_irq();", `count${(c.otherStep ?? -1) < 0 ? "--" : "++"};   /* ${hex(c.address)} */`, "__set_PRIMASK(old);", "```", "",
        "A stronger way is to remove the count and compare the two indexes. Then each variable is written by one side only. The queue then holds one element less, because full and empty must look different.", "",
        `**Check the fix:** run this hunt again with the corrected firmware. This time the bug was caught after ${duration(x.at - h.started)}; watch for at least several times longer.`, ""];
    }
    if (x.kind === "deadlock") {
      const t = x.tasks!;
      return [...out, ...t.map((k, i) => `${i + 1}. \`${k.name}\` waits for mutex ${object(k.wait!.object)}, which \`${h.os?.tasks.get(k.wait!.holder!)?.name ?? "?"}\` holds.`), "",
        t.length === 1 ? "**Fix:** use a recursive mutex (`xSemaphoreCreateRecursiveMutex`), or do not take the mutex a second time." : "**Fix:** take the mutexes in the same order in every task. Where that is not possible, wait with a time limit, and give back the first mutex when the second is not free.", ""];
    }
    if (x.kind === "task-stack") {
      const t = x.tasks![0], s = an.taskStarts.find((k) => k.name === t.name);
      return [...out, `The task needs more than its ${t.size ?? "?"} bytes. ${s?.depth.recursive ? "Its code calls itself, so its need depends on the data and has no fixed limit." : s ? `The deepest chain of calls in its code needs ${depth(s.depth)}, and saving the registers up to 204 bytes more.` : "Look for large local arrays and `printf` in this task."}`, "",
        "What lies below the stack was, or will be, overwritten. Errors in other tasks can be a result of this.", "",
        `**Fix:** ${s?.depth.recursive ? "replace the recursion with a loop, or limit its depth; then" : "give the task a larger stack in `xTaskCreate`;"} measure again. Set \`configCHECK_FOR_STACK_OVERFLOW\` to 2, so that the firmware reports this itself.`, ""];
    }
    const o = h.overflow;
    if (o) return [...out, `**${o.task.neverUsed === undefined && o.overwrote.length ? "Probably" : "Very likely"} a stack overflow in task \`${o.task.name}\`.** ${o.task.neverUsed !== undefined ? `Only ${o.task.neverUsed} of its ${o.task.size ?? "?"} bytes were never used` : o.overwrote.length ? "This firmware does not fill its stacks, so the use cannot be measured" : "Its stack was used to the very end"}${o.overwrote.length ? `, and the record of task ${o.overwrote.map((n) => `\`${n}\``).join(", ")}, just below it, was destroyed` : ""}. What was caught above can be a result of this.`, "",
      "**Fix:** give this task a larger stack in `xTaskCreate`, or make its code use less (large local arrays, `printf`, code that calls itself). Then run the hunt again.", ""];
    const text: Record<string, string> = {
      queue: "The code does not show why the count moved. Look for code that clears the queue or changes it from another place.",
      halted: "Look at the PC in the registers. The BKPT or assert at that address shows why it stopped.",
      lockup: "The most common causes are a stack overflow, or a crash inside the fault handler itself.",
      fault: "The code address of the fault is stored on the stack. diagnose_crash reads it, but it stops the CPU.",
      "interrupt-storm": "The interrupt code may not clear the flag that started it. Example: a received byte is not read because the buffer is full.",
      restart: "Possible causes: the watchdog, a drop in the supply voltage, the external reset line, or a reset asked for by the firmware. The chip's reset-cause register (RCC on STM32) tells them apart.",
      "main-stuck": "The main program is probably waiting for something that never comes. The code addresses above show where.",
      "interrupts-stopped": h.os
        ? "The most common cause is a failed `configASSERT`, or the stack overflow or malloc failed hook: they switch interrupts off and wait for ever. The other is a critical section that is entered and never left. The code addresses above show where the CPU is; if there are none, run the hunt again with haltOnCapture."
        : "Interrupts were switched off (`__disable_irq`) and never on again, or an error handler waits for ever with interrupts off. The code addresses above show where the CPU is; if there are none, run the hunt again with haltOnCapture.",
      "task-stopped": "The task waits for something that no longer comes: look for the code that should give it, and for a path that skips it. This can also be normal, if the task had nothing to do because nothing was sent to the board.",
      "task-starved": "A task with a higher priority, or the same priority, never waits. Look in it for a loop without `vTaskDelay` or another call that waits.",
    };
    return [...out, text[x.kind === "queue-already" ? "queue" : x.kind === "in-fault-handler" ? "fault" : x.kind], ""];
  }
}
