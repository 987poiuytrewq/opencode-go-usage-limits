import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildTui } from "../../scripts/build-tui";

/**
 * The published package exports a prebuilt bundle, not raw .tsx, because
 * OpenCode loads npm plugins from node_modules and Solid's JSX transform skips
 * that directory. These checks guard the bundle's compile output without
 * needing a real OpenCode host. The packed-install E2E covers the host side.
 */
const outdir = join(import.meta.dir, "../../node_modules/.cache/built-bundle");
let code = "";

beforeAll(async () => {
  rmSync(outdir, { recursive: true, force: true });
  mkdirSync(outdir, { recursive: true });
  await buildTui(outdir);
  code = readFileSync(join(outdir, "tui.js"), "utf8");
});

afterAll(() => rmSync(outdir, { recursive: true, force: true }));

describe("built TUI bundle", () => {
  test("is compiled with Solid's JSX transform", () => {
    expect(code).toContain("createComponent");
    expect(code).not.toContain("jsxDEV");
    expect(code).not.toContain("jsx-runtime");
  });

  test("does not import React, which the host does not provide", () => {
    expect(code).not.toMatch(/from\s+["']react(\/[^"']*)?["']/);
  });

  test("leaves host-provided packages external", () => {
    for (const specifier of [
      "@opencode/plugin/tui",
      "@opentui/core",
      "@opentui/solid",
      "solid-js",
    ]) {
      expect(code).toContain(`from "${specifier}"`);
    }
  });

  test("exports the plugin as the default export", () => {
    expect(code).toMatch(/export\s*{[^}]*\bas default\b[^}]*}|export default/);
  });

  test("the package manifest points ./tui at the bundle, not raw source", () => {
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dir, "../../package.json"), "utf8"),
    ) as { exports: Record<string, string>; files: string[] };
    expect(manifest.exports["./tui"]).toBe("./dist/tui.js");
    expect(manifest.files).toContain("dist/");
  });
});
