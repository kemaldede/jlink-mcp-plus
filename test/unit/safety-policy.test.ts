import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs"; import * as os from "os"; import * as path from "path";
import { SafetyPolicy, gdbCommandRisk, jlinkCommandRisk, lineBreakIn } from "../../src/safety/policy";

describe("read-only GDB commands", () => {
  const safe = ["bt", "bt full", "info registers", "p loop_count", "print/x *(uint32_t*)0x40013800", "p a == b", "p x <= 3 && y != 4", "p x >= 1",
    "x/16xw 0x20000000", "break main", "break fw.c:12 if n == 5", "p sizeof(sensor_t)", "p (int)(x)", "list 16,19", "info line *0x08000012",
    "continue", "next", "finish", "monitor halt", "p buf[3]", "print \"a=b\"", "disassemble /s main", "watch flag", "delete"];
  for (const c of safe) test(`allows: ${c}`, () => assert.equal(gdbCommandRisk(c), null));
  const risky = ["set var x = 1", "set {int}0x20000000 = 5", "p x = 5", "p x += 1", "p x <<= 1", "p x++", "p --x", "print motor_on()", "p (*fp)(1)", "p table[0](1)",
    "p ((void(*)(int))0x8001234)(5)", "call stop()", "monitor flash erase", "monitor reset", "mon reset", "load", "restore f.bin binary 0", "jump main", "return",
    "shell rm x", "!ls", "| p x | sh", "pipe p x | sh", "python print(1)", "source f.gdb", "thread apply all monitor flash erase", "frame apply all call f()",
    "-gdb-set var x=1", "12-data-write-memory 0 x 4 1", "maintenance flush", "define x", "commands 1", "tb f if x=1", "display x=1", "with language c -- call f()", "se var x = 1", "p $_shell(\"ls\")"];
  for (const c of risky) test(`blocks: ${c}`, () => assert.notEqual(gdbCommandRisk(c), null));
});

describe("read-only J-Link commands", () => {
  for (const c of ["mem 0x20000000, 10", "regs", "halt", "go", "ShowHWStatus", "license show", "mem32 0xE0042000 1"]) test(`allows: ${c}`, () => assert.equal(jlinkCommandRisk(c), null));
  for (const c of ["erase", "Erase 0x08000000, 0x08000800", "loadfile x.hex", "w4 0x20000000 1", "w1 0,1", "r", "wreg r0 1", "exec SetX = 1", "savebin f 0 10", "license add X", "unlock kinetis", "power on", "loadbin a,0", "SetPC 0"])
    test(`blocks: ${c}`, () => assert.notEqual(jlinkCommandRisk(c), null));
});

describe("the lock", () => {
  test("is locked by default and opens only for a limited time", () => {
    let now = 1_000_000; const p = new SafetyPolicy({ now: () => now });
    assert.match(p.refuse("erase", {}) ?? "", /BLOCKED/);
    assert.equal(p.unlock(999), 60, "never longer than the maximum");
    assert.equal(p.refuse("erase", {}), null);
    now += 60 * 60_000 + 1;
    assert.match(p.refuse("erase", {}) ?? "", /BLOCKED/);
  });
  test("gdb_load is blocked only when it would flash", () => {
    const p = new SafetyPolicy();
    assert.equal(p.refuse("gdb_load", { elfFile: "a.elf" }), null);
    assert.notEqual(p.refuse("gdb_load", { elfFile: "a.elf", flash: true }), null);
  });
  test("reads the unlock file, and ignores expired, far-future and damaged ones", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-")), unlockFile = path.join(dir, "u"), now = 2_000_000_000_000;
    const p = new SafetyPolicy({ unlockFile, now: () => now }), sec = now / 1000;
    assert.equal(p.isUnlocked(), false);
    for (const [text, want] of [[sec + 600, true], [sec - 1, false], [sec + 86400, false], ["Infinity", false], ["yes", false], ["", false]] as const) {
      fs.writeFileSync(unlockFile, `${text}\n`); assert.equal(p.isUnlocked(), want, String(text));
    }
    fs.writeFileSync(unlockFile, String(sec + 600)); assert.equal(p.lock().ok, true);
    assert.equal(fs.existsSync(unlockFile), false); fs.rmSync(dir, { recursive: true });
  });
  test("raw commands for other probes are blocked, because nothing checks them", () =>
    assert.notEqual(SafetyPolicy.risk("probe_command", { commands: ["halt"] }, "openocd"), null));
  test("finds line breaks, also inside lists", () => {
    assert.equal(lineBreakIn("a\nerase"), true); assert.equal(lineBreakIn(["mem 0,4", "x\rerase"]), true); assert.equal(lineBreakIn("ok"), false);
  });
});
