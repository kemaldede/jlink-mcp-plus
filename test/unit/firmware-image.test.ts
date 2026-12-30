import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs"; import * as os from "os"; import * as path from "path";
import { parseFirmware, compare, outsideFlash, vectorWarning, uniform } from "../../src/firmware/image";
import { planAreas } from "../../src/firmware/service";
import { repoRoot } from "../helpers";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "img-"));
const file = (name: string, data: string | Buffer) => { const p = path.join(dir, name); fs.writeFileSync(p, data); return p; };

describe("firmware files", () => {
  test("a real ELF and the HEX made from it hold the same bytes", () => {
    const d = path.join(repoRoot(), "test/hil/fixture");
    const elf = parseFirmware(path.join(d, "rtt-fixture.elf")), hex = parseFirmware(path.join(d, "rtt-fixture.hex"));
    assert.ok(elf.size > 500);
    assert.deepEqual(elf.segments.map((s) => [s.address, s.data.toString("hex")]), hex.segments.map((s) => [s.address, s.data.toString("hex")]));
    assert.equal(vectorWarning(elf), null);
  });
  test("HEX with an upper address, and joined neighbours", () => {
    const i = parseFirmware(file("a.hex", ":020000040800F2\r\n:0400000001020304F2\r\n:0400040005060708DE\r\n:00000001FF\r\n"));
    assert.equal(i.segments.length, 1); assert.equal(i.segments[0].address, 0x08000000); assert.equal(i.segments[0].data.toString("hex"), "0102030405060708");
  });
  test("damaged or cut files are refused", () => {
    assert.throws(() => parseFirmware(file("b.hex", ":0400000001020304F3\n:00000001FF\n")), /checksum/);
    assert.throws(() => parseFirmware(file("c.hex", ":0400000001020304F2\n")), /cut short/);
    assert.throws(() => parseFirmware(file("d.elf", "hello")), /not a valid ELF/);
    assert.throws(() => parseFirmware(file("e.bin", "abc")), /baseAddress/);
    assert.throws(() => parseFirmware(file("f.txt", "abc")), /Unknown/);
    assert.throws(() => parseFirmware(file("g.bin", ""), 0), /empty/);
    assert.throws(() => parseFirmware(path.join(dir, "none.hex")), /Cannot read/);
  });
  test("S-records", () => {
    const i = parseFirmware(file("a.srec", "S30908000000010203 04E4\nS70500000000FA\n".replace(" ", "")));
    assert.equal(i.segments[0].address, 0x08000000); assert.equal(i.segments[0].data.toString("hex"), "01020304");
  });
});

describe("comparing and layout", () => {
  test("counts every byte and joins nearby places", () => {
    const a = Buffer.alloc(1000), b = Buffer.alloc(1000); b[10] = 1; b[20] = 1; b[900] = 1;
    const d = compare(0x100, a, b); assert.equal(d.bytes, 3);
    assert.deepEqual(d.ranges, [{ address: 0x10a, size: 11 }, { address: 0x100 + 900, size: 1 }]);
  });
  test("a shorter buffer is a difference, not a match", () => assert.equal(compare(0, Buffer.alloc(8), Buffer.alloc(6)).bytes, 2));
  test("finds parts outside the flash", () => {
    const img = parseFirmware(file("h.bin", Buffer.alloc(100)), 0x0803fff0);
    assert.equal(outsideFlash(img, [{ address: 0x08000000, size: 0x40000 }]).length, 1);
  });
  test("uniform", () => { assert.equal(uniform(Buffer.alloc(4, 255)), 255); assert.equal(uniform(Buffer.from([1, 2])), null); });
  test("backup areas: firmware banks yes, option bytes small, external memory skipped", () => {
    const p = planAreas([{ address: 0x0100a150, size: 0x20 }, { address: 0, size: 0x200000 }, { address: 0x40100000, size: 0x10000 }, { address: 0x60000000, size: 0x4000000 }, { address: 0x12000000, size: 0x4000000 }]);
    assert.deepEqual(p.main.map((a) => a.address), [0, 0x40100000]); assert.equal(p.small.length, 1); assert.equal(p.skipped.length, 2);
  });
});
