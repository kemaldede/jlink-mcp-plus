import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs"; import * as os from "os"; import * as path from "path";
import { analyzeFirmware, Analysis } from "../../src/hunt/analyze";
import { Symbols } from "../../src/hunt/symbols";
import { parseFirmware } from "../../src/firmware/image";
import { rttText } from "../../src/hunt/hunt";
import { HuntService } from "../../src/hunt/service";
import { JLinkMcpServer } from "../../src/mcp/server";
import { repoRoot } from "../helpers";

const RAM = [{ address: 0x20000000, size: 0x2000 }];
const elf = (v: string) => path.join(repoRoot(), `test/fixtures/hunt/queues-${v}.elf`);
function load(v: string): { a: Analysis; name: (x: number) => string } {
  const sy = Symbols.fromElf(fs.readFileSync(elf(v)))!;
  return { a: analyzeFirmware(parseFirmware(elf(v)).segments, RAM, 0x08000000), name: (x) => sy.variable(x) ?? String(x) };
}

describe("finding what to watch, from machine code only", () => {
  for (const v of ["O0", "O1", "O2", "Os", "m0"]) {
    test(`${v}: finds every unprotected shared variable and no protected one`, () => {
      const { a, name } = load(v);
      assert.deepEqual(a.counters.map((c) => name(c.address)).sort(), ["bad_count", "flags", "mod_count", "shared_ring+4", "task_count"]);
      const bad = a.counters.find((c) => name(c.address) === "bad_count")!;
      assert.deepEqual([bad.interruptStep, bad.otherStep, bad.sure, bad.width], [1, -1, true, 1]);
      assert.equal(a.counters.find((c) => name(c.address) === "task_count")!.sure, false, "a task reached only through a pointer is less certain");
    });
    test(`${v}: finds the queues with their indexes, count and length`, () => {
      const { a, name } = load(v);
      const q = (b: string) => a.queues.find((x) => name(x.buffer) === b)!;
      for (const [buffer, w, r, c, n] of [["bad_buf", "bad_in", "bad_out", "bad_count", 40], ["safe_buf", "safe_in", "safe_out", "safe_count", 24], ["shared_ring+6", "shared_ring", "shared_ring+2", "shared_ring+4", 64]] as const) {
        assert.deepEqual([q(buffer).writeIndex, q(buffer).readIndex, q(buffer).count!].map(name), [w, r, c]); assert.ok(q(buffer).lengths.includes(n));
      }
    });
    test(`${v}: finds signs of life on both sides`, () => {
      const { a, name } = load(v), of = (n: string) => a.activity.find((x) => name(x.address) === n)?.where;
      assert.deepEqual([of("ticks"), of("main_loops"), of("task_loops")], ["interrupt", "main", "pointer"]);
    });
  }
  test("random bytes instead of a program do not hang or crash it", () => {
    let seed = 1; const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16;
    for (let k = 0; k < 20; k++) {
      const b = Buffer.alloc(32768); for (let i = 0; i < b.length; i++) b[i] = rnd();
      b.writeUInt32LE(0x20002000, 0); for (let i = 1; i < 60; i++) b.writeUInt32LE(0x08000200 + 64 * i + 1, 4 * i);
      analyzeFirmware([{ address: 0x08000000, data: b }], RAM, 0x08000000);
    }
  });
  test("no vector table is an error, not an empty result", () => {
    assert.throws(() => analyzeFirmware([{ address: 0x08000000, data: Buffer.alloc(1024, 0xff) }], RAM, 0x08000000), /no valid vector table/);
  });
});

test("the RTT text comes out in the right order", () => {
  const b = Buffer.alloc(256); b.write("SEGGER RTT\0", 0, "latin1");
  b.writeUInt32LE(0x20000080, 28); b.writeUInt32LE(16, 32); b.writeUInt32LE(4, 36); b.write("wrld hello wo", 0x80 + 3, "latin1"); b.write("rld", 0x80, "latin1");
  assert.match(rttText(b, 0x20000000)!, /hello/); assert.equal(rttText(Buffer.alloc(256), 0x20000000), undefined);
});

/** The whole path: scripted J-Link Commander, simulated chip, real analysis, report on disk. */
describe("a hunt on the simulated chip", () => {
  let dir: string, server: any, hunts: HuntService, a: Analysis;
  const P = (f: string) => path.join(dir, f), state = () => JSON.parse(fs.readFileSync(P("state.json"), "utf8"));
  const log = () => fs.readFileSync(P("log.txt"), "utf8");
  const sy = Symbols.fromElf(fs.readFileSync(elf("O2")))!;
  const addr = (n: string) => { for (let x = 0x20000000; x < 0x20000400; x++) if (sy.variable(x) === n) return x; throw new Error(n); };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hunt-")); process.env.FAKE_JLINK_STATE = dir;
    const chip = Buffer.alloc(0x40000, 0xff); for (const s of parseFirmware(elf("O2")).segments) s.data.copy(chip, s.address - 0x08000000);
    fs.writeFileSync(P("flash.bin"), chip); a = load("O2").a;
    server = new JLinkMcpServer({ type: "jlink", jlink: { device: "STM32F103VC", installDir: path.join(repoRoot(), "test/fixtures/fake-jlink") } } as any,
      undefined, undefined, "gdb-not-used", undefined, { backupDir: P("backups") });
    hunts = server.hunts;
  });
  afterEach(() => { server.dispose(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

  async function hunt(sim: object | undefined, o: object = {}, extra: object = {}) {
    const queue = { count: addr("bad_count"), write: addr("bad_in"), read: addr("bad_out"), buffer: addr("bad_buf"), length: 40 };
    fs.writeFileSync(P("state.json"), JSON.stringify({ halted: false, ...extra, sim: sim && { queue, ticks: [addr("ticks")], loops: [addr("main_loops"), addr("task_loops")], ...sim } }));
    const r = await hunts.start({ hours: 1, intervalMs: 5, learnMs: 5, haltOnCapture: false, ...o });
    assert.ok(r.ok, r.text);
    return r.text;
  }
  const end = async () => { await hunts.current!.waitForEnd(25_000); return { h: hunts.current!, text: hunts.status() }; };

  test("a lost count is caught, explained and reported, without stopping the CPU", async () => {
    const first = await hunt({ failAt: 90, fail: "lost" });
    assert.match(first, new RegExp(`RISK without waiting: 0x${addr("bad_count").toString(16)}`), "the risk is reported before anything fails");
    const { h, text } = await end();
    assert.equal(h.state, "found"); assert.equal(h.alarm!.kind, "queue"); assert.equal(h.alarm!.missing, 1);
    assert.equal(h.alarm!.queue!.count, addr("bad_count")); assert.equal(h.alarm!.length, 40);
    assert.match(text, /count of a data queue is 1 too low/); assert.match(text, /__disable_irq/); assert.match(text, /exactly the direction that was seen/);
    assert.equal(fs.statSync(path.join(h.opts.dir, "ram-running-20000000.bin")).size, 0xc000);
    assert.doesNotMatch(log(), /CMD (halt|go|r|w[124]|loadfile|erase)\b/, "nothing but reads was sent"); assert.equal(state().halted, false);
  });
  test("a healthy board gives no alarm, and the report does not call it healthy", async () => {
    await hunt({}); const limit = Date.now() + 30_000;
    while (hunts.current!.active && hunts.current!.polls <= 20 && Date.now() < limit) await new Promise((r) => setTimeout(r, 50));
    assert.ok(hunts.current!.active); assert.ok(hunts.current!.polls > 20);
    const text = await hunts.stop(); assert.equal(hunts.current!.state, "stopped"); assert.match(text, /does not prove that there is no bug/);
  });
  test("a queue that is already wrong at the start is reported", async () => {
    await hunt({ failAt: 1, fail: "lost" }); const { h, text } = await end();
    assert.equal(h.alarm!.kind, "queue-already"); assert.match(text, /already like this/);
  });
  for (const [fail, kind, words] of [["crash", "fault", /invalid address was read or written/], ["lockup", "lockup", /LOCKUP/], ["restart", "restart", /restarted by itself/],
    ["storm", "interrupt-storm", /does not get out of interrupt IRQ 24/], ["main-stuck", "main-stuck", /main program stopped.*Interrupts are still running/]] as const) {
    test(`${fail} is recognised`, async () => {
      await hunt({ failAt: 80, fail }); const { h, text } = await end();
      assert.equal(h.alarm?.kind, kind); assert.match(text, words);
    });
  }
  test("with permission, the CPU is stopped for the registers and then runs again", async () => {
    await hunt({ failAt: 80, fail: "lost" }, { haltOnCapture: true, elfFile: elf("O2") }); const { h, text } = await end();
    assert.ok(h.capture!.halted); assert.match(h.capture!.registers!, /PC = 08001000/); assert.equal(state().halted, false);
    assert.match(text, /`bad_count`/); assert.match(text, /`bad_get`/); assert.match(text, /1 too low/); assert.match(log(), /CMD halt/);
  });
  test("a CPU that is stopped by someone else is reported and left stopped", async () => {
    await hunt({}, {}, { halted: true }); const { h } = await end();
    assert.equal(h.alarm!.kind, "halted"); assert.equal(state().halted, true);
  });
  test("failed reads do not end the hunt and are not an alarm", async () => {
    await hunt({}); while (hunts.current!.state !== "watching") await new Promise((r) => setTimeout(r, 50));
    // A separate file, because the simulated chip rewrites state.json all the time.
    const stop = Date.now() + 8000; fs.writeFileSync(P("no-answer"), "");
    while (hunts.current!.failures === 0 && Date.now() < stop) await new Promise((r) => setTimeout(r, 7));
    fs.rmSync(P("no-answer"));
    assert.ok(hunts.current!.failures > 0); const n = hunts.current!.polls; await new Promise((r) => setTimeout(r, 2500));
    assert.ok(hunts.current!.active, hunts.status()); assert.ok(hunts.current!.polls > n);
  });
  test("an ELF of other firmware gives no names", async () => {
    assert.match(await hunt({}, { elfFile: elf("Os") }), /does NOT match/); assert.equal(hunts.current!.opts.symbols, undefined);
  });
  test("other tools cannot disturb a hunt, and closing the server leaves a report", async () => {
    await hunt({});
    const r = await server.runGuarded("halt", {}, async () => { throw new Error("halt must not run"); });
    assert.match(r.content[0].text, /bug hunt is watching/);
    const file = hunts.current!.reportFile; server.dispose(); assert.match(fs.readFileSync(file, "utf8"), /None of the watched rules/);
  });
  test("a protected or empty chip is refused", async () => {
    fs.writeFileSync(P("flash.bin"), Buffer.alloc(0x40000, 0xff)); fs.writeFileSync(P("state.json"), JSON.stringify({ halted: false }));
    assert.match((await hunts.start({ hours: 1, intervalMs: 5, haltOnCapture: false })).text, /flash is empty/);
  });
});

test("memory whose text looks like hex is still read correctly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hunt-")); process.env.FAKE_JLINK_STATE = dir;
  const ram = Buffer.alloc(0xc000); ram.write("AB CD 12 34 EF 0", 0, "latin1"); ram.write("AB", 0x20, "latin1");
  fs.writeFileSync(path.join(dir, "ram.bin"), ram); fs.writeFileSync(path.join(dir, "flash.bin"), Buffer.alloc(0x40000)); fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ halted: false }));
  const server: any = new JLinkMcpServer({ type: "jlink", jlink: { device: "STM32F103VC", installDir: path.join(repoRoot(), "test/fixtures/fake-jlink") } } as any);
  const r = await server.probe.readMany([{ address: 0x20000000, size: 40 }, { address: 0x20000020, size: 2 }]);
  assert.ok(r.ok, r.error); assert.ok(r.blocks[0].equals(ram.subarray(0, 40))); assert.ok(r.blocks[1].equals(ram.subarray(0x20, 0x22)));
  server.dispose(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
