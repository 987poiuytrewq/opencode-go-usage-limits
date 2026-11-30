import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "bun";
import {
  diagnostics,
  E2EHost,
  isE2E,
  OPENCODE_BIN,
  type TmuxPane,
} from "./harness";

/**
 * The directory-based E2E loads `src/tui.tsx` straight from the checkout. Users
 * get the package from npm, where OpenCode installs it under its own cache's
 * `node_modules`. Solid's JSX transform is path-based and skips `node_modules`,
 * so a plugin that ships raw `.tsx` can work from a checkout and still be
 * broken once installed. This test installs the real `npm pack` tarball.
 *
 * Opt-in because it needs the network for the plugin's own dependencies:
 *   make test-e2e-packed
 */
const enabled = isE2E() && process.env.PACKED_E2E === "1";

async function run(
  command: string,
  args: string[],
  cwd: string,
  env?: Record<string, string | undefined>,
): Promise<string> {
  const proc = spawn([command, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
    new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} exited ${code}\n${stderr.trim() || stdout.trim()}`,
    );
  }
  return stdout;
}

describe.skipIf(!enabled)("E2E: npm-packed plugin installation", () => {
  let host: E2EHost;
  let pane: TmuxPane | undefined;
  let scratch: string;
  let registry: Server | undefined;
  let tarballRequests = 0;

  beforeAll(async () => {
    const sourceRoot = resolve(import.meta.dir, "../..");
    scratch = mkdtempSync(join(tmpdir(), "opencode-go-limits-packed-"));
    const artifactDir = join(scratch, "artifact");
    mkdirSync(artifactDir);

    const packOutput = await run(
      "npm",
      ["pack", "--json", "--pack-destination", artifactDir, sourceRoot],
      sourceRoot,
    );
    const pack = JSON.parse(
      packOutput.slice(packOutput.indexOf("[\n")),
    ) as Array<{
      filename: string;
    }>;
    const filename = pack[0]?.filename ?? "";
    const tarball = join(artifactDir, filename);
    expect(existsSync(tarball)).toBe(true);
    const manifest = JSON.parse(
      readFileSync(join(sourceRoot, "package.json"), "utf8"),
    ) as Record<string, unknown> & { name: string; version: string };
    const tarballBytes = readFileSync(tarball);

    // OpenCode resolves a bare plugin name through npm. Serve this tarball for
    // the package name and proxy everything else to the public registry.
    let registryUrl = "";
    registry = createServer((request, response) => {
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (path === `/${manifest.name}`) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            name: manifest.name,
            "dist-tags": { latest: manifest.version },
            versions: {
              [manifest.version]: {
                ...manifest,
                dist: {
                  tarball: `${registryUrl}/${filename}`,
                  shasum: createHash("sha1").update(tarballBytes).digest("hex"),
                  integrity: `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`,
                },
              },
            },
          }),
        );
        return;
      }
      if (path.endsWith(filename)) {
        tarballRequests += 1;
        response.writeHead(200, { "content-type": "application/octet-stream" });
        response.end(tarballBytes);
        return;
      }
      void fetch(`https://registry.npmjs.org${request.url ?? "/"}`)
        .then(async (upstream) => {
          response.writeHead(upstream.status, {
            "content-type":
              upstream.headers.get("content-type") ??
              "application/octet-stream",
          });
          response.end(Buffer.from(await upstream.arrayBuffer()));
        })
        .catch((error: unknown) => {
          response.writeHead(502);
          response.end(String(error));
        });
    });
    await new Promise<void>((resolveListen, reject) => {
      registry?.once("error", reject);
      registry?.listen(0, "127.0.0.1", () => resolveListen());
    });
    const address = registry.address();
    if (!address || typeof address === "string") {
      throw new Error("Could not allocate a local npm registry port");
    }
    registryUrl = `http://127.0.0.1:${address.port}`;

    // Start with no plugin registered, then install through the real CLI so the
    // plugin lands in OpenCode's own npm cache, exactly as it does for users.
    host = await E2EHost.create({ plugins: [] });
    try {
      await run(OPENCODE_BIN, ["plugin", "add", manifest.name], host.repo, {
        ...host.env(),
        npm_config_registry: registryUrl,
        BUN_CONFIG_REGISTRY: registryUrl,
      });
      pane = await host.startTui(`packed-${Date.now()}`);
      await pane.waitForText("OpenCode", 45_000);
    } catch (error) {
      host.markFailed();
      if (pane) console.error(await diagnostics(pane, host));
      else console.error(host.readLogTail());
      throw error;
    }
  }, 240_000);

  afterAll(async () => {
    await host?.cleanup();
    await new Promise<void>((done) =>
      registry ? registry.close(() => done()) : done(),
    );
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  test("installs the tarball from the registry into OpenCode's npm cache", () => {
    expect(tarballRequests).toBeGreaterThan(0);
    const config = JSON.parse(readFileSync(host.cliConfig, "utf8")) as {
      plugins?: unknown[];
    };
    expect(JSON.stringify(config.plugins)).toContain(
      "opencode-go-usage-limits",
    );
  });

  test("the sidebar renders when loaded from the npm install", async () => {
    try {
      if (!pane) throw new Error("TUI did not start");
      await pane.sendKey("C-x");
      await Bun.sleep(500);
      await pane.sendKey("n");
      await Bun.sleep(500);
      await pane.sendLiteral("e2e");
      await pane.sendKey("Enter");

      const screen = await pane.waitForText("OpenCode Go", 60_000);
      expect(screen).toContain("OpenCode Go");
    } catch (error) {
      host.markFailed();
      if (pane) console.error(await diagnostics(pane, host));
      throw error;
    }
  }, 120_000);
});
