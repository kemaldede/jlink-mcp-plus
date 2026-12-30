import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs"; import * as os from "os"; import * as path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { JLinkMcpServer } from "../../src/mcp/server";
import { repoRoot } from "../helpers";

/**
 * The whole server, over MCP, against a scripted J-Link Commander and chip.
 * What is asserted is what the chip received and what ends up in its flash.
 */
let dir: string, server: any, client: Client, ask: { action: string; content?: any } | null, asked: string[];
const P = (f: string) => path.join(dir, f);
const state = () => JSON.parse(fs.readFileSync(P("state.json"), "utf8"));
const setState = (s: object) => fs.writeFileSync(P("state.json"), JSON.stringify(s));
const flash = () => fs.readFileSync(P("flash.bin"));
const log = () => fs.existsSync(P("log.txt")) ? fs.readFileSync(P("log.txt"), "utf8") : "";
const backups = () => fs.existsSync(P("backups")) ? fs.readdirSync(P("backups")) : [];

function firmware(fill: number, size = 3000): Buffer {
  const b = Buffer.alloc(size, fill); b.writeUInt32LE(0x20008000, 0); b.writeUInt32LE(0x08000101, 4); return b;
}
async function call(name: string, args: object = {}) {
  const r: any = await client.callTool({ name, arguments: args as any });
  return { text: r.content.map((c: any) => c.text).join("\n"), error: !!r.isError };
}
async function start(elicitation = true) {
  server = new JLinkMcpServer({ type: "jlink", jlink: { device: "STM32F103VC", installDir: path.join(repoRoot(), "test/fixtures/fake-jlink") } } as any,
    undefined, undefined, "gdb-not-used", undefined, { backupDir: P("backups"), policy: { unlockHint: "run-unlock 15" } });
  client = new Client({ name: "t", version: "1" }, { capabilities: elicitation ? { elicitation: {} } : {} });
  if (elicitation) client.setRequestHandler(ElicitRequestSchema, async (r: any) => { asked.push(r.params.message); return ask as any; });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.server.connect(a), client.connect(b)]);
}
const allow = async () => { ask = { action: "accept", content: { allow: true } }; return call("unlock_changes", { reason: "test the flash tool" }); };

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "plus-")); process.env.FAKE_JLINK_STATE = dir; asked = []; ask = { action: "decline" };
  const chip = Buffer.alloc(0x40000, 0xff); firmware(0x11, 6000).copy(chip); fs.writeFileSync(P("flash.bin"), chip); setState({ halted: false });
  await start();
});
afterEach(async () => { await client.close(); server.dispose(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

describe("the lock, through the real server", () => {
  test("nothing that changes the chip gets through while locked", async () => {
    const before = flash();
    fs.writeFileSync(P("n.bin"), firmware(0x22));
    for (const [n, a] of [["erase", {}], ["erase_range", { address: "0x08000000", size: 10 }], ["flash", { filePath: P("n.bin"), baseAddress: "0x08000000" }],
      ["write_memory", { address: "0x20000000", value: "0x1" }], ["gdb_load", { elfFile: "x.elf", flash: true }], ["gdb_command", { command: "monitor flash erase" }],
      ["probe_command", { commands: ["mem 0x0, 4", "erase"] }], ["probe_command", { commands: ["mem 0x0, 4\nerase"] }], ["rtt_send", { data: "go" }]] as const) {
      const r = await call(n, a); assert.ok(r.error, n); assert.match(r.text, /BLOCKED/, n);
    }
    assert.equal(log(), "", "the chip received nothing at all"); assert.ok(flash().equals(before));
  });
  test("only the user's yes unlocks it", async () => {
    for (const a of [{ action: "decline" }, { action: "cancel" }, { action: "accept", content: { allow: false } }]) {
      ask = a; assert.match((await call("unlock_changes", { reason: "erase it" })).text, /Still LOCKED/);
      assert.match((await call("erase")).text, /BLOCKED/);
    }
    assert.match(asked[0], /erase it/); assert.match(asked[0], /motor/);
    assert.match((await allow()).text, /user allowed/);
    assert.ok(!/BLOCKED/.test((await call("write_memory", { address: "0x20000000", value: "0x1" })).text));
    await call("lock_changes"); assert.match((await call("erase")).text, /BLOCKED/);
  });
  test("a client that cannot ask the user gets the manual command, not access", async () => {
    await client.close(); server.dispose(); await start(false);
    const r = await call("unlock_changes", { reason: "erase it" });
    assert.ok(r.error); assert.match(r.text, /run-unlock 15/); assert.match((await call("erase")).text, /BLOCKED/);
  });
});

describe("no surprise resets", () => {
  test("an unreachable chip is not reset, by any reading tool", async () => {
    setState({ halted: false, unreachable: true });
    for (const [n, a] of [["read_registers", {}], ["read_memory", { address: "0xE0042000", length: 4 }], ["snapshot", {}], ["halt", {}], ["resume", {}], ["diagnose_crash", {}],
      ["backup_firmware", {}], ["start_debug_session", {}], ["gdb_connect", {}], ["probe_command", { commands: ["regs"] }], ["device_info", {}]] as const) {
      const r = await call(n, a); assert.match(r.text, /CPU state now: UNKNOWN/, n);
    }
    assert.ok(!/RESET/.test(log()), log()); assert.match(log(), /CONNECT gentle/);
  });
  test("it works again as soon as the chip answers", async () => {
    setState({ unreachable: true }); await call("read_registers"); setState({ halted: false });
    assert.match((await call("read_registers")).text, /RUNNING/);
  });
});

describe("CPU state", () => {
  test("reading registers leaves a running CPU running and a stopped one stopped", async () => {
    for (const halted of [false, true]) {
      setState({ halted });
      for (const [n, a] of [["read_registers", {}], ["read_register", { register: "PC" }], ["device_info", {}], ["read_memory", { address: "0x08000000", length: 16 }]] as const) {
        const r = await call(n, a); assert.equal(state().halted, halted, n); assert.match(r.text, halted ? /HALTED/ : /RUNNING/, n);
      }
    }
  });
  test("halt lasts after the connection closes; resume undoes it", async () => {
    assert.match((await call("halt")).text, /HALTED/); assert.equal(state().halted, true);
    assert.match((await call("resume")).text, /RUNNING/); assert.equal(state().halted, false);
  });
  test("a breakpoint outside a debug session is refused, not faked", async () =>
    assert.match((await call("set_breakpoint", { address: "0x08000100" })).text, /No breakpoint was set/));
});

describe("backup and compare", () => {
  test("saves the exact flash and the settings area, without stopping the CPU", async () => {
    const r = await call("backup_firmware"); assert.ok(!r.error, r.text);
    const d = path.join(P("backups"), backups()[0]);
    assert.ok(fs.readFileSync(path.join(d, "flash-08000000.bin")).equals(flash())); assert.equal(fs.statSync(path.join(d, "settings-1FFFF800.bin")).size, 24);
    assert.match(r.text, /RUNNING/); assert.ok(!/CMD halt/.test(log()));
    await call("backup_firmware"); assert.equal(backups().length, 2, "never overwrites");
  });
  test("protected, unstable and failing reads are not called a backup", async () => {
    for (const s of [{ protected: true }, { noisy: true }, { saveFails: true }]) {
      setState(s); const r = await call("backup_firmware"); assert.ok(r.error, JSON.stringify(s)); assert.ok(!/Backup saved/.test(r.text));
    }
    assert.equal(backups().length, 0);
  });
  test("finds a matching and a different file", async () => {
    fs.writeFileSync(P("same.bin"), firmware(0x11, 6000)); fs.writeFileSync(P("other.bin"), firmware(0x12, 6000));
    assert.match((await call("verify_firmware", { filePath: P("same.bin"), baseAddress: "0x08000000" })).text, /^MATCH/);
    assert.match((await call("verify_firmware", { filePath: P("other.bin"), baseAddress: "0x08000000" })).text, /^DIFFERENT: 5992 of 6000/);
  });
});

describe("flash and erase", () => {
  const args = () => ({ filePath: P("n.bin"), baseAddress: "0x08000000" });
  beforeEach(async () => { fs.writeFileSync(P("n.bin"), firmware(0x22)); await allow(); });
  test("backs up, writes, checks and starts", async () => {
    const old = flash(), r = await call("flash", args()); assert.ok(!r.error, r.text);
    assert.ok(flash().subarray(0, 3000).equals(firmware(0x22))); assert.match(r.text, /all 3000 bytes match/); assert.match(r.text, /started/); assert.match(r.text, /RUNNING/);
    assert.ok(fs.readFileSync(path.join(P("backups"), backups()[0], "flash-08000000.bin")).equals(old));
    assert.match(r.text, /Other parts of the flash also changed/, "the rest of the sector was erased, and it says so");
    await call("flash", { filePath: path.join(P("backups"), backups()[0], "flash-08000000.bin"), baseAddress: "0x08000000" });
    assert.ok(flash().equals(old), "the backup restores the chip");
  });
  test("a bad write is reported, and the firmware is not started", async () => {
    setState({ halted: false, badWrite: true }); const r = await call("flash", args());
    assert.ok(r.error); assert.match(r.text, /FLASH FAILED: 1 of 3000/); assert.match(r.text, /HALTED/); assert.match(r.text, /old firmware is in/); assert.equal(state().halted, true);
  });
  test("no backup, no write", async () => {
    setState({ protected: true }); const old = flash(), r = await call("flash", args());
    assert.ok(r.error); assert.match(r.text, /Nothing was written/); assert.ok(flash().equals(old)); assert.ok(!/loadfile/.test(log()));
  });
  test("the wrong file never reaches the chip", async () => {
    fs.writeFileSync(P("bad.hex"), ":0400000001020304F3\n:00000001FF\n");
    for (const a of [{ filePath: P("n.bin"), baseAddress: "0x00000000" }, { filePath: P("n.bin"), baseAddress: "0x0803FFF0" }, { filePath: P("n.bin") }, { filePath: P("bad.hex") }, { filePath: P("no.hex") }, { filePath: P("n.bin"), baseAddress: "flash" }])
      assert.ok((await call("flash", a)).error, JSON.stringify(a));
    assert.ok(!/loadfile/.test(log()));
  });
  test("start:false leaves it stopped; the same firmware is not written twice", async () => {
    assert.match((await call("flash", { ...args(), start: false })).text, /HALTED/);
    const n = log().split("loadfile").length; assert.match((await call("flash", args())).text, /already has exactly/); assert.equal(log().split("loadfile").length, n);
  });
  test("erase_range reports what else went, and stays inside the flash", async () => {
    const r = await call("erase_range", { address: "0x08000800", size: 100 }); assert.ok(!r.error, r.text);
    assert.ok(flash().subarray(2048, 4096).every((x) => x === 0xff)); assert.equal(flash()[2047], 0x11); assert.equal(flash()[4096], 0x11, "the next sector is untouched");
    assert.match(r.text, /also changed/); assert.match(r.text, /HALTED/);
    assert.ok((await call("erase_range", { address: "0x20000000", size: 4 })).error);
  });
  test("erase empties the chip after saving it", async () => {
    const old = flash(); assert.match((await call("erase")).text, /is empty/); assert.ok(flash().every((x) => x === 0xff));
    assert.ok(fs.readFileSync(path.join(P("backups"), backups()[0], "flash-08000000.bin")).equals(old));
  });
});

describe("probe status", () => {
  test("reads the board voltage without touching the chip", async () => {
    assert.match((await call("probe_status")).text, /3\.30 V\. The board has power/); assert.ok(!/CONNECT/.test(log()));
    setState({ vtref: "0.012" }); assert.match((await call("probe_status")).text, /no power/);
  });
  test("set_speed changes the setting", async () => { await call("set_speed", { kHz: 400 }); assert.match((await call("probe_status")).text, /400 kHz/); });
});
