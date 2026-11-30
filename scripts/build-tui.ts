// Builds dist/tui.js, the file the package's "./tui" export points at.
//
// The package must not ship raw .tsx. OpenCode installs npm plugins under its
// own cache's node_modules, and @opentui/solid's transform skips node_modules,
// so the JSX would be compiled as React and fail to load ("Cannot find package
// 'react'"). Compile it here with the same Solid transform instead.
//
// `bun build` on the CLI does not apply that transform, hence this script.
import solidTransformPlugin from "@opentui/solid/bun-plugin";

export async function buildTui(outdir = "dist") {
  const result = await Bun.build({
    entrypoints: ["src/tui.tsx"],
    outdir,
    target: "bun",
    plugins: [solidTransformPlugin],
    // Provided by the host (peers) or by the plugin's own dependencies.
    external: [
      "@opencode/plugin/tui",
      "@opentui/core",
      "@opentui/solid",
      "solid-js",
    ],
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("TUI bundle build failed");
  }
  return result;
}

if (import.meta.main) {
  await buildTui().catch(() => process.exit(1));
}
