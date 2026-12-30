import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { repoRoot } from "../helpers";

/** Several files carry the name and version. Nothing at build time notices when they stop agreeing. */
const root = repoRoot(__dirname);
const read = (p: string) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));

const pkg = read("package.json");
const plugin = read(".claude-plugin/plugin.json");
const marketplace = read(".claude-plugin/marketplace.json");

describe("release manifests agree with each other", () => {
  test("versions match across package.json, the lock file and the plugin", () => {
    assert.equal(read("package-lock.json").version, pkg.version, "package-lock.json drifted");
    assert.equal(plugin.version, pkg.version, "plugin.json drifted");
  });

  test("the marketplace points at a plugin that exists", () => {
    assert.equal(marketplace.plugins[0].name, plugin.name);
    for (const skill of plugin.skills ?? []) {
      assert.ok(fs.existsSync(path.join(root, skill)), `missing skill dir: ${skill}`);
      assert.ok(fs.existsSync(path.join(root, skill, "SKILL.md")), `missing SKILL.md in ${skill}`);
    }
  });
});

describe("shipped configs are portable", () => {
  // Both of these were tracked with an absolute path into one developer's home
  // directory, so anyone who cloned the repo got a config that could not work
  // and gave no clue why.
  for (const f of ["mcp-config.json", ".mcp.json"]) {
    test(`${f} has no machine-specific paths`, () => {
      const raw = fs.readFileSync(path.join(root, f), "utf8");
      assert.ok(!/\/Users\/|\/home\/|[A-Z]:\\\\/.test(raw), `${f} contains an absolute path`);
    });

    test(`${f} names no specific target device`, () => {
      // A path is not the only machine-specific thing a config can carry.
      // .mcp.json ships with the plugin, so a device baked into it is wrong
      // for every user who is not the person who committed it — and it
      // defeats check_setup / search_devices / set_device, which exist
      // precisely so nobody has to guess.
      //
      // This file carried a hardcoded device from its first commit in April.
      // A test written the same day for hardcoded *paths* looked straight at
      // it and did not see the hardware.
      const entry = Object.values(read(f).mcpServers)[0] as any;
      const device = entry.env?.JLINK_DEVICE;
      assert.ok(!device || device === "Unspecified",
        `${f} pins JLINK_DEVICE to ${JSON.stringify(device)}; that is per-user config`);
    });

    test(`${f} is valid JSON with an mcpServers block`, () => {
      const d = read(f);
      assert.ok(d.mcpServers, "clients look for mcpServers");
      const entry = Object.values(d.mcpServers)[0] as any;
      assert.ok(entry.command, "needs a command to launch");
    });
  }

  test("the example config starts this server, and says that the path must be filled in", () => {
    const entry = Object.values(read("mcp-config.json").mcpServers)[0] as any;
    assert.equal(entry.command, "node");
    assert.match(entry.args[0], /^<path to jlink-mcp-plus>/);
  });
});

describe("the documentation does not lie about the tool count", () => {
  // It said 31 for months while the server had 44. A number that specific
  // reads as checked, so a stale one is worse than none — and the install
  // section it sat next to was stale in the same way, telling people to clone
  // and hand-write four JSON files long after the package was on npm.
  test("matches the tools actually registered", () => {
    const src = fs.readFileSync(path.join(root, "src/mcp/server.ts"), "utf8");
    const registered = (src.match(/this\.server\.tool\(/g) ?? []).length;
    const readme = fs.readFileSync(path.join(root, "docs/reference.md"), "utf8");
    const claimed = Number((readme.match(/## Tools \((\d+)\)/) ?? [])[1]);
    assert.equal(claimed, registered,
      `docs/reference.md says ${claimed} tools, server.ts registers ${registered}`);
  });

  test("the install section is near the top, where someone stuck will look", () => {
    // It had drifted to line 561, below Environment Variables and Design
    // Decisions. Good instructions nobody reaches are not instructions.
    const lines = fs.readFileSync(path.join(root, "README.md"), "utf8").split("\n");
    const at = lines.findIndex((l) => /^## Getting started/.test(l));
    assert.ok(at > 0, "there should be a Getting started section");
    assert.ok(at < 200, `Getting started is at line ${at + 1}; too far down to find`);
  });
});

describe("the server reports its own version honestly", () => {
  // It said 0.3.2 while the package was 0.6.0 — three releases stale. Every
  // client that connected, every registry that scraped us and every bug
  // report anyone filed carried the wrong number, and nothing could notice,
  // because a literal is always internally consistent with itself.
  test("matches package.json", () => {
    const { packageVersion } = require("../../src/utils/version");
    assert.equal(packageVersion(), pkg.version);
  });

  test("no version literal is left in the source", () => {
    // The fix is worth nothing if the next one is typed in by hand.
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { walk(p); continue; }
        if (!e.name.endsWith(".ts")) continue;
        const body = fs.readFileSync(p, "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, "")   // block comments
          .replace(/\/\/[^\n]*/g, "");         // line comments
        for (const m of body.matchAll(/version:\s*["'](\d+\.\d+\.\d+)["']/g)) {
          offenders.push(`${path.relative(root, p)} -> ${m[1]}`);
        }
      }
    };
    walk(path.join(root, "src"));
    assert.deepEqual(offenders, [],
      `hardcoded version(s): ${offenders.join(", ")} — derive from package.json instead`);
  });
});
