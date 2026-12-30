import { test } from "node:test";
import assert from "node:assert/strict";
import { JLinkBackend } from "../../src/probe/jlink";
import { ProcessManager } from "../../src/utils/process-manager";

test("unit tests cannot find a real J-Link", async () => {
  assert.equal(process.env.JLINK_MCP_NO_HARDWARE, "1", "run the tests with npm test");
  const b = new JLinkBackend({ device: "NRF52840_XXAA" }, new ProcessManager());
  assert.match((b as any).jlinkExe, /nonexistent/);
  assert.match((b as any).gdbServerExe, /nonexistent/);
  assert.equal((await b.halt()).success, false);
});
