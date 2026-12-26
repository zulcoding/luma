import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { APP_PAGE_HTML } from "../src/app-page.ts";
import { createRelayServer, type RelayServer } from "../src/server.ts";
import { MockUpstreamConnector } from "../src/upstream.ts";

/**
 * Automated a11y harness (zero-dep, CI-gated).
 *
 * Covers the axe-rule equivalents that can be checked deterministically
 * from the shipped markup/CSS without a browser: accessible names for
 * static controls, aria-hidden on focusable elements, positive tabindex,
 * live regions, dialog labelling, WCAG contrast of the theme tokens,
 * visible keyboard focus, and prefers-reduced-motion. It is NOT
 * axe-core and does not replace a screen-reader pass; deterministic
 * state screenshots live in scripts/a11y-screenshots.ts.
 */

const staticHtml = APP_PAGE_HTML.split("<script>")[0];

function attr(tag: string, name: string): string | null {
  const m = tag.match(new RegExp(`${name}="([^"]*)"`));
  return m ? m[1] : null;
}

function elements(name: string): { open: string; text: string }[] {
  const re = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>|<${name}\\b[^>]*>`, "g");
  return [...staticHtml.matchAll(re)].map((m) => ({
    open: m[0].slice(0, m[0].indexOf(">") + 1),
    text: (m[1] ?? "").replace(/<[^>]*>/g, "").trim(),
  }));
}

function themeVars(selector: string): Record<string, string> {
  const block = APP_PAGE_HTML.match(
    new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\{([^}]*)\\}`),
  );
  if (!block) throw new Error(`theme block not found: ${selector}`);
  const vars: Record<string, string> = {};
  for (const m of block[1].matchAll(/(--[a-z-]+):\s*(#[0-9a-fA-F]{6})/g))
    vars[m[1]] = m[2].toLowerCase();
  return vars;
}

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const lin = c.map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("a11y harness: names, focus, live regions", () => {
  test("html lang is set", () => {
    expect(staticHtml).toContain('<html lang="id"');
  });

  test("every static input/textarea/button has an accessible name (not placeholder-only)", () => {
    const labelled = new Set(
      [...staticHtml.matchAll(/<label[^>]*\bfor="([^"]+)"/g)].map((m) => m[1]),
    );
    const unnamed: string[] = [];
    for (const name of ["input", "textarea", "button"]) {
      for (const el of elements(name)) {
        const id = attr(el.open, "id");
        const named =
          (attr(el.open, "aria-label") ?? "").trim() !== "" ||
          (attr(el.open, "aria-labelledby") ?? "").trim() !== "" ||
          (id !== null && labelled.has(id)) ||
          el.text !== "";
        if (!named) unnamed.push(el.open);
      }
    }
    expect(unnamed).toEqual([]);
  });

  test("login password and composer are labelled by name, not placeholder", () => {
    expect(staticHtml).toContain('id="login-pass" placeholder="Kata sandi" aria-label="Kata sandi"');
    expect(staticHtml).toContain('id="composer-input"');
    expect(staticHtml).toContain('aria-label="Tulis pesan untuk Luma"');
  });

  test("no aria-hidden on keyboard-focusable static elements, no positive tabindex", () => {
    // aria-hidden is only allowed with tabindex="-1" (mouse/drag surface
    // with a single labelled equivalent control, e.g. #orb-avatar vs
    // #orb-expand) — the axe aria-hidden-focus allowance.
    for (const name of ["input", "textarea", "button", "a"]) {
      for (const el of elements(name)) {
        if (attr(el.open, "aria-hidden") === "true")
          expect(attr(el.open, "tabindex")).toBe("-1");
      }
    }
    for (const m of staticHtml.matchAll(/tabindex="(-?\d+)"/g))
      expect(Number(m[1])).toBeLessThanOrEqual(0);
  });

  test("login dialog labelling + live regions exist and resolve", () => {
    expect(staticHtml).toContain('id="login-gate" role="dialog" aria-modal="true"');
    for (const ref of ["login-title", "login-desc"])
      expect(staticHtml).toContain(`id="${ref}"`);
    expect(staticHtml).toContain('aria-labelledby="login-title"');
    expect(staticHtml).toContain('aria-describedby="login-desc"');
    expect(staticHtml).toContain('id="login-err" role="alert"');
    expect(staticHtml).toContain('id="toast-stack" aria-live="polite"');
  });

  test("visible keyboard focus for buttons and login controls", () => {
    expect(APP_PAGE_HTML).toContain("button:focus-visible{outline:2px solid var(--muted)");
    expect(APP_PAGE_HTML).toContain("#login-pass:focus-visible");
    expect(APP_PAGE_HTML).toContain("#login-btn:focus-visible");
    expect(APP_PAGE_HTML).toContain(".icon-btn:focus-visible");
  });

  test("prefers-reduced-motion disables animation and transition", () => {
    const block = APP_PAGE_HTML.match(
      /@media \(prefers-reduced-motion:reduce\)\{([\s\S]*?)\n\}/,
    );
    expect(block).not.toBeNull();
    expect(block![1]).toContain("animation-duration:.01ms!important");
    expect(block![1]).toContain("animation-iteration-count:1!important");
    expect(block![1]).toContain("transition-duration:.01ms!important");
  });
});

describe("a11y harness: WCAG contrast of theme tokens (>= 4.5)", () => {
  const dark = themeVars(":root");
  const light = { ...dark, ...themeVars('html[data-theme="light"]') };
  const pairs: [string, string][] = [
    ["--text", "--bg"],
    ["--text", "--panel"],
    ["--muted", "--bg"],
    ["--muted", "--panel"],
    ["--danger-text", "--panel"],
    ["--on-accent", "--accent"],
  ];
  for (const [theme, vars] of [["dark", dark], ["light", light]] as const) {
    for (const [fg, bg] of pairs) {
      test(`${theme} ${fg} on ${bg}`, () => {
        expect(vars[fg]).toBeDefined();
        expect(vars[bg]).toBeDefined();
        expect(contrast(vars[fg], vars[bg])).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});

describe("a11y screenshots: workspace states (gate-disabled loopback)", () => {
  const servers: RelayServer[] = [];
  afterAll(async () => {
    for (const s of servers) await s.stop();
  });

  function startWorkspaceRelay(nodeEnv: string) {
    const server = createRelayServer({
      port: 0,
      hostname: "127.0.0.1",
      allowedOrigins: "http://127.0.0.1",
      upstream: new MockUpstreamConnector(),
      log: () => {},
      accessPassword: "",
      gateDisabled: true,
      nodeEnv,
      agentRunner: "mock",
    });
    servers.push(server);
    return `http://127.0.0.1:${server.port}`;
  }

  test("script captures workspace desktop+mobile with all gate-disable guards", () => {
    const script = readFileSync(
      new URL("../scripts/a11y-screenshots.ts", import.meta.url),
      "utf8",
    );
    expect(script).toContain('name: "workspace-desktop1440"');
    expect(script).toContain('name: "workspace-mobile390"');
    expect(script).toContain("gateDisabled: true");
    expect(script).toContain('nodeEnv: "test"');
    expect(script).toContain('accessPassword: ""');
    expect(script).toContain('hostname: "127.0.0.1"');
  });

  test("disabled+authed status is the path checkAuth opens workspace on", async () => {
    const base = startWorkspaceRelay("test");
    const res = await fetch(`${base}/api/auth/status`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ gate: "disabled", authed: true });
  });

  test("gate disable without NODE_ENV test fails closed (setup notice, not workspace)", async () => {
    const base = startWorkspaceRelay("production");
    const res = await fetch(`${base}/api/auth/status`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ gate: "not_configured", authed: false });
  });
});
