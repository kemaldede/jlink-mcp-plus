import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs"; import * as os from "os"; import * as path from "path"; import * as zlib from "zlib";
import { BugHunt, HuntProbe } from "../../src/hunt/hunt";
import { analyzeFirmware } from "../../src/hunt/analyze";
import { FreeRtos } from "../../src/hunt/freertos";
import { repoRoot } from "../helpers";

/**
 * RAM of real FreeRTOS V11.1 programs, recorded in QEMU 24 times while they ran; the source is in test/fixtures/freertos.
 * Pictures 0-7 are healthy. The fault begins after 2 s, before picture 8.
 * v0: -O2. v1: -O0, long list items, short names. v2: -Os, integrity words, stacks not filled.
 */
const RAM = { address: 0x20000000, size: 24576 };
function load(name: string): { code: { address: number; data: Buffer }[]; frames: Buffer[] } {
  const b = zlib.gunzipSync(fs.readFileSync(path.join(repoRoot(), `test/fixtures/freertos/ram/${name}.gz`))), n = b.readUInt32LE(0), frames: Buffer[] = [];
  for (let i = 0, last = Buffer.alloc(RAM.size); i < b.readUInt32LE(4); i++) {
    const d = b.subarray(8 + n + i * RAM.size, 8 + n + (i + 1) * RAM.size);
    frames.push(last = Buffer.from(d.map((x, k) => x ^ last[k])));
  }
  return { code: [{ address: 0, data: b.subarray(8, 8 + n) }], frames };
}

/** Each check sees the next picture. A check after the last picture ends the hunt. */
async function replay(name: string, change?: (f: Buffer[]) => void): Promise<{ h: BugHunt; report: string }> {
  const { code, frames } = load(name); change?.(frames);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rtos-")); let i = -1, h: BugHunt;
  const cut = (r: { address: number; size: number }, f: Buffer) => {
    if (r.address >= RAM.address && r.address + r.size <= RAM.address + RAM.size) return Buffer.from(f.subarray(r.address - RAM.address, r.address - RAM.address + r.size));
    const w = Buffer.alloc(r.size); if (r.address === 0xe000edf0) w.writeUInt32LE(0x10001); return w;
  };
  const probe: HuntProbe = {
    readMany: async (list) => { i++; if (i >= frames.length - 1) h.stop(); const f = frames[Math.min(i, frames.length - 1)]; return { ok: true, blocks: list.map((r) => cut(r, f)) }; },
    readBlocks: async (list) => ({ ok: true, blocks: list.map((r) => cut(r, frames[Math.min(Math.max(i, 0), frames.length - 1)])) }),
    captureHalted: async () => { throw new Error("the CPU must not be stopped"); },
  };
  h = new BugHunt(probe, { device: "SIM", dir, ram: [RAM], code, vectorTable: 0, intervalMs: 1, hours: 1, haltOnCapture: false, learnMs: 1, stillMs: 0 });
  void h.run(); await h.waitForEnd(20_000);
  const report = fs.readFileSync(path.join(dir, "report.md"), "utf8"); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  assert.doesNotMatch(report, /[^\x00-\x7F×≥]|undefined|NaN|\[object/);
  return { h, report };
}

describe("FreeRTOS without symbols", () => {
  for (const v of [0, 1, 2]) {
    const s = (n: string) => (v === 1 ? n.slice(0, 7) : n);
    test(`v${v}: finds every task with its priority and stack`, () => {
      const { code, frames } = load(`v${v}-f0`), a = analyzeFirmware(code, [RAM], 0);
      const sizes = new Map(a.taskStarts.map((t) => [t.name, t.stackBytes]));
      const o = FreeRtos.find([{ address: RAM.address, data: frames[4] }], a.tracer, { size: sizes })!;
      assert.deepEqual([...o.tasks.values()].map((t) => `${s(t.name)} ${t.size}`).sort(), ["IDLE 384", "Tmr Svc 512", "comm 768", "control 640", "logger 512", "sensor 640"]);
      assert.deepEqual([...o.tasks.values()].map((t) => t.neverUsed !== undefined), Array(6).fill(v !== 2));
      for (const n of ["sensor", "control", "logger", "comm"]) assert.ok(a.taskStarts.some((t) => t.name === n), n);
      assert.equal(a.taskStarts.find((t) => t.name === "comm")!.depth.recursive, true);
      assert.equal(a.taskStarts.find((t) => t.name === "sensor")!.depth.recursive, false);
    });
    test(`v${v}: a healthy program raises no alarm`, async () => {
      const { h, report } = await replay(`v${v}-f0`);
      assert.equal(h.alarm, undefined, JSON.stringify(h.events)); assert.equal(h.state, "stopped"); assert.ok(h.polls >= 20); assert.match(report, /None of the watched rules/);
    });
    test(`v${v}: a deadlock names both tasks and both mutexes`, async () => {
      const { h, report } = await replay(`v${v}-f1`);
      assert.equal(h.alarm?.kind, "deadlock", JSON.stringify(h.events)); assert.deepEqual(h.alarm!.tasks!.map((t) => t.name).sort(), ["control", "sensor"]);
      assert.match(report, /`sensor` waits for mutex `0x\w+`, which `control` holds/); assert.match(report, /`control` waits for mutex `0x\w+`, which `sensor` holds/);
    });
    test(`v${v}: a lost signal names the task that waits`, async () => {
      const { h, report } = await replay(`v${v}-f2`);
      assert.equal(h.alarm?.kind, "task-stopped", JSON.stringify(h.events)); assert.deepEqual(h.alarm!.tasks!.map((t) => t.name), ["logger"]); assert.match(report, /waits for semaphore/);
    });
    test(`v${v}: a failed configASSERT is seen as stopped interrupts`, async () => {
      const { h, report } = await replay(`v${v}-f4`);
      assert.equal(h.alarm?.kind, "interrupts-stopped", JSON.stringify(h.events)); assert.match(report, /configASSERT/);
    });
    test(`v${v}: a task that keeps the CPU is named`, async () => {
      const { h } = await replay(`v${v}-f5`);
      assert.equal(h.alarm?.kind, "task-starved", JSON.stringify(h.events)); assert.equal(h.alarm!.running, "control"); assert.ok(h.alarm!.tasks!.some((t) => t.name === "comm"));
    });
  }
  test("a PC clock that goes back does not hide the bug", async (c) => {
    let time = Date.now(); c.mock.method(Date, "now", () => (time -= 1000));
    const { h } = await replay("v0-f5");
    assert.equal(h.alarm?.kind, "task-starved", JSON.stringify(h.events));
  });
  test("a stack that becomes full is caught, with the right task", async () => {
    // The last 16 bytes of the stack of `comm` are written from picture 12 on.
    const { code, frames } = load("v0-f0"), a = analyzeFirmware(code, [RAM], 0), o = FreeRtos.find([{ address: RAM.address, data: frames[0] }], a.tracer)!;
    const stack = [...o.tasks.values()].find((t) => t.name === "comm")!.stack - RAM.address;
    const { h, report } = await replay("v0-f0", (f) => f.slice(12).forEach((x) => x.writeUInt32LE(0x1234, stack + 8)));
    assert.equal(h.alarm?.kind, "task-stack", JSON.stringify(h.events)); assert.equal(h.alarm!.tasks![0].name, "comm"); assert.match(report, /calls itself/);
  });
  test("an overflow that jumps over the end and destroys the next task is caught", async () => {
    const { code, frames } = load("v0-f3"), a = analyzeFirmware(code, [RAM], 0), o = FreeRtos.find([{ address: RAM.address, data: frames[0] }], a.tracer)!;
    const logger = [...o.tasks.values()].find((t) => t.name === "logger")!.tcb - RAM.address;
    const { h, report } = await replay("v0-f3", (f) => f.slice(20).forEach((x) => x.fill(0x55, logger, logger + 80)));
    assert.equal(h.alarm?.kind, "task-stack", JSON.stringify(h.events)); assert.deepEqual([h.alarm!.tasks![0].name, h.alarm!.overwrote], ["comm", ["logger"]]);
    assert.match(report, /stack of task `comm` overflowed.*`logger`/);
  });
  test("a growing stack is shown as low before anything breaks", async () => {
    const { report } = await replay("v0-f3"); assert.match(report, /`comm` .*\*\*\(low\)\*\*/);
  });
  test("RAM without tasks gives no tasks", () => {
    const { code } = load("v0-f0"), a = analyzeFirmware(code, [RAM], 0);
    let x = 1; const noise = Buffer.alloc(RAM.size).map(() => (x = (Math.imul(x, 1103515245) + 12345) >>> 0) >>> 16);
    for (const data of [Buffer.alloc(RAM.size), Buffer.alloc(RAM.size, 0xff), Buffer.from(noise)]) assert.equal(FreeRtos.find([{ address: RAM.address, data }], a.tracer), undefined);
  });
});
