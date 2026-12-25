/**
 * Deterministic a11y/visual state screenshots (local evidence harness).
 *
 * Starts the relay in-process with the mock upstream and a dummy
 * local-only password, then captures fixed states with a headless
 * Chromium binary: login desktop 1440x900, login mobile 390x844, and
 * login desktop with prefers-reduced-motion forced. Viewport, state,
 * and virtual-time budget are fixed; webfont CDN loading can still
 * vary pixels, so treat shots as state evidence, not pixel goldens.
 *
 * Usage: bun run scripts/a11y-screenshots.ts [outDir]
 * Chrome discovery: $CHROME_BIN, else Playwright cache
 * (~/.cache/ms-playwright/chromium_headless_shell-*), else
 * chromium/google-chrome on PATH. Exits 2 with a clear message when
 * no browser binary is available (CI runs the markup/contrast harness
 * in test/a11y-harness.test.ts instead; this script is not CI-gated).
 * No deploy, no real credential, loopback only.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRelayServer } from "../src/server.ts";
import { MockUpstreamConnector } from "../src/upstream.ts";

function findChrome(): string | null {
  if (process.env.CHROME_BIN && existsSync(process.env.CHROME_BIN))
    return process.env.CHROME_BIN;
  const cache = join(homedir(), ".cache", "ms-playwright");
  if (existsSync(cache)) {
    const shells = readdirSync(cache)
      .filter((d) => d.startsWith("chromium_headless_shell-"))
      .sort()
      .reverse();
    for (const d of shells) {
      const bin = join(cache, d, "chrome-headless-shell-linux64", "chrome-headless-shell");
      if (existsSync(bin)) return bin;
    }
  }
  for (const name of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
    const r = spawnSync("which", [name], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

const chrome = findChrome();
if (!chrome) {
  console.error(
    "a11y-screenshots: no Chromium binary found (set CHROME_BIN). " +
      "Markup/contrast harness still runs in CI: bun test test/a11y-harness.test.ts",
  );
  process.exit(2);
}

const outDir = process.argv[2] ?? "/tmp/luma-a11y-shots";
mkdirSync(outDir, { recursive: true });

const server = createRelayServer({
  port: 0,
  hostname: "127.0.0.1",
  allowedOrigins: "http://127.0.0.1",
  upstream: new MockUpstreamConnector(),
  log: () => {},
  accessPassword: "dummy-local-screenshot-only",
  agentRunner: "mock",
});
const url = `http://127.0.0.1:${server.port}/`;

const states = [
  { name: "login-desktop1440", size: "1440,900", extra: [] as string[] },
  { name: "login-mobile390", size: "390,844", extra: [] as string[] },
  {
    name: "login-desktop1440-reduced-motion",
    size: "1440,900",
    extra: ["--force-prefers-reduced-motion"],
  },
];

// Async spawn is required: the relay runs in this same process, so a
// blocking spawnSync would starve it and Chrome would time out.
function runChrome(args: string[]): Promise<{ status: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(chrome!, args, { timeout: 60_000 });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => resolve({ status: null, stderr: String(e) }));
    child.on("close", (status) => resolve({ status, stderr }));
  });
}

let failed = false;
try {
  for (const s of states) {
    const file = join(outDir, `${s.name}.png`);
    const r = await runChrome([
      "--no-sandbox",
      "--disable-gpu",
      "--hide-scrollbars",
      "--virtual-time-budget=6000",
      `--window-size=${s.size}`,
      ...s.extra,
      `--screenshot=${file}`,
      url,
    ]);
    if (r.status !== 0 || !existsSync(file)) {
      failed = true;
      console.error(`a11y-screenshots: ${s.name} FAILED status=${r.status} ${r.stderr.slice(-400)}`);
    } else {
      console.log(`a11y-screenshots: ${s.name} -> ${file}`);
    }
  }
} finally {
  await server.stop();
}
process.exit(failed ? 1 : 0);
