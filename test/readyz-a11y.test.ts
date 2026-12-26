import { afterAll, describe, expect, test } from "bun:test";
import { buildSha, createRelayServer, type RelayServer } from "../src/server.ts";
import { MockUpstreamConnector, type UpstreamConnector } from "../src/upstream.ts";
import { GeminiUpstreamConnector } from "../src/gemini-upstream.ts";
import { APP_PAGE_HTML } from "../src/app-page.ts";

const servers: RelayServer[] = [];
const savedBrainKey = process.env.NINEROUTER_API_KEY;

function start(opts: { password?: string; upstream?: UpstreamConnector } = {}) {
  const server = createRelayServer({
    port: 0,
    hostname: "127.0.0.1",
    allowedOrigins: "https://luma.example",
    upstream: opts.upstream ?? new MockUpstreamConnector(),
    log: () => {},
    accessPassword: opts.password ?? "",
    agentRunner: "mock",
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

afterAll(async () => {
  if (savedBrainKey === undefined) delete process.env.NINEROUTER_API_KEY;
  else process.env.NINEROUTER_API_KEY = savedBrainKey;
  for (const s of servers) await s.stop();
});

describe("/readyz", () => {
  test("200 only when brain+gate+upstream configured, no secrets", async () => {
    process.env.NINEROUTER_API_KEY = "test-brain-key-value";
    const base = start({ password: "kata-sandi-uji" });
    const res = await fetch(`${base}/readyz`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toEqual({
      ok: true,
      ready: true,
      checks: { brain: "configured", gate: "configured", upstream: "configured" },
      buildSha: "unknown",
    });
    expect(JSON.stringify(body)).not.toContain("test-brain-key-value");
    expect(JSON.stringify(body)).not.toContain("kata-sandi-uji");
  });

  test("503 when brain missing (healthz stays 200 liveness)", async () => {
    delete process.env.NINEROUTER_API_KEY;
    const base = start({ password: "kata-sandi-uji" });
    const res = await fetch(`${base}/readyz`);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.ready).toBe(false);
    expect(body.checks.brain).toBe("not_configured");
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });

  test("503 when gate not configured", async () => {
    process.env.NINEROUTER_API_KEY = "test-brain-key-value";
    const base = start({ password: "" });
    const res = await fetch(`${base}/readyz`);
    expect(res.status).toBe(503);
    expect((await res.json()).checks.gate).toBe("not_configured");
  });

  test("503 when upstream not configured; Gemini connector reports it", async () => {
    process.env.NINEROUTER_API_KEY = "test-brain-key-value";
    expect(new GeminiUpstreamConnector({ apiKey: "" }).configured).toBe(false);
    expect(new GeminiUpstreamConnector({ apiKey: "k" }).configured).toBe(true);
    expect(
      new GeminiUpstreamConnector({ apiKey: "k", model: "" }).configured,
    ).toBe(false);
    const base = start({
      password: "kata-sandi-uji",
      upstream: new GeminiUpstreamConnector({ apiKey: "" }),
    });
    const res = await fetch(`${base}/readyz`);
    expect(res.status).toBe(503);
    expect((await res.json()).checks.upstream).toBe("not_configured");
  });
});

describe("login dialog a11y", () => {
  test("dialog name/description bound to heading/desc, error is alert", () => {
    expect(APP_PAGE_HTML).toContain(
      'role="dialog" aria-modal="true" aria-labelledby="login-title" aria-describedby="login-desc"',
    );
    expect(APP_PAGE_HTML).not.toContain('aria-label="Masuk ke Luma"');
    expect(APP_PAGE_HTML).toContain('<h1 id="login-title" tabindex="-1">');
    expect(APP_PAGE_HTML).toContain('id="login-err" role="alert"');
  });

  async function authCase(resp: unknown) {
    const focused: string[] = [];
    const mk = (name: string) => ({
      textContent: "",
      disabled: false,
      style: {} as Record<string, string>,
      focus: () => focused.push(name),
      classes: new Set<string>(),
      classList: {
        add(c: string) { (this as any).owner.classes.add(c); },
        remove(c: string) { (this as any).owner.classes.delete(c); },
      } as any,
    });
    const gate: any = mk("gate");
    gate.classList.owner = gate;
    const els: Record<string, any> = {
      "#login-gate": gate,
      "#login-err": mk("err"),
      "#login-title": mk("title"),
      "#login-desc": mk("desc"),
      "#login-pass": mk("pass"),
      "#login-btn": mk("btn"),
    };
    const body: any = mk("body");
    body.classList.owner = body;
    body.classes.add("auth-pending");
    const a = APP_PAGE_HTML.indexOf("function checkAuth");
    const b = APP_PAGE_HTML.indexOf("function wireLogin", a);
    const src = APP_PAGE_HTML.slice(a, b);
    const fn = new Function("fetch", "document", "$", src + "; return checkAuth;")(
      async () => resp,
      { body },
      (s: string) => els[s],
    );
    fn();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    return { els, focused };
  }

  test("setup notice: heading is dialog name and receives focus", async () => {
    const { els, focused } = await authCase({
      ok: true,
      status: 200,
      json: async () => ({ gate: "not_configured", authed: false }),
    });
    expect(els["#login-title"].textContent).toBe("Luma belum siap");
    expect(focused).toEqual(["title"]);
  });

  test("login prompt: password field receives focus", async () => {
    const { els, focused } = await authCase({
      ok: true,
      status: 200,
      json: async () => ({ gate: "configured", authed: false }),
    });
    expect(els["#login-title"].textContent).toBe("Masuk ke Luma");
    expect(focused).toEqual(["pass"]);
  });
});

describe("buildSha marker", () => {
  test("echoes only hex SHA, fail-closed otherwise", () => {
    expect(buildSha({ LUMA_BUILD_SHA: "88432E89569F" })).toBe("88432e89569f");
    expect(buildSha({})).toBe("unknown");
    expect(buildSha({ LUMA_BUILD_SHA: "unknown" })).toBe("unknown");
    expect(buildSha({ LUMA_BUILD_SHA: "not a sha; secret" })).toBe("unknown");
    expect(buildSha({ LUMA_BUILD_SHA: "abc" })).toBe("unknown");
  });
  test("baked SHA wins over stale runtime env; baked unknown stays unknown", () => {
    const full = "f7d01c823cb33e60a9c321b8456dcd5735c28ac8";
    expect(buildSha({ LUMA_BUILD_SHA_BAKED: full, LUMA_BUILD_SHA: "88432e89569f" })).toBe(full);
    expect(buildSha({ LUMA_BUILD_SHA_BAKED: "unknown", LUMA_BUILD_SHA: full })).toBe("unknown");
    expect(buildSha({ LUMA_BUILD_SHA_BAKED: "bogus", LUMA_BUILD_SHA: full })).toBe("unknown");
    expect(buildSha({ LUMA_BUILD_SHA: full })).toBe(full);
  });
  test("compose passes build arg + documented full-HEAD command (offline)", async () => {
    const compose = await Bun.file(new URL("../docker-compose.yml", import.meta.url)).text();
    expect(compose).toContain("LUMA_BUILD_SHA: ${LUMA_BUILD_SHA:-unknown}");
    expect(compose).toContain('LUMA_BUILD_SHA="$(git rev-parse HEAD)" docker compose up -d --build');
    const dockerfile = await Bun.file(new URL("../Dockerfile", import.meta.url)).text();
    expect(dockerfile).toContain("ARG LUMA_BUILD_SHA=unknown");
    expect(dockerfile).toContain("ENV LUMA_BUILD_SHA_BAKED=${LUMA_BUILD_SHA}");
    const readme = await Bun.file(new URL("../README.md", import.meta.url)).text();
    expect(readme).toContain('LUMA_BUILD_SHA="$(git rev-parse HEAD)" docker compose up -d --build');
  });
  test("both endpoints report full baked SHA, ignoring stale runtime", async () => {
    const full = "f7d01c823cb33e60a9c321b8456dcd5735c28ac8";
    const prevBaked = process.env.LUMA_BUILD_SHA_BAKED;
    const prev = process.env.LUMA_BUILD_SHA;
    process.env.LUMA_BUILD_SHA_BAKED = full;
    process.env.LUMA_BUILD_SHA = "88432e89569f";
    process.env.NINEROUTER_API_KEY = "test-brain-key-value";
    try {
      const base = start({ password: "kata-sandi-uji" });
      expect((await (await fetch(`${base}/healthz`)).json()).buildSha).toBe(full);
      expect((await (await fetch(`${base}/readyz`)).json()).buildSha).toBe(full);
    } finally {
      if (prevBaked === undefined) delete process.env.LUMA_BUILD_SHA_BAKED;
      else process.env.LUMA_BUILD_SHA_BAKED = prevBaked;
      if (prev === undefined) delete process.env.LUMA_BUILD_SHA;
      else process.env.LUMA_BUILD_SHA = prev;
    }
  });
  test("healthz carries marker without env leak", async () => {
    const prev = process.env.LUMA_BUILD_SHA;
    process.env.LUMA_BUILD_SHA = "leak-me-not";
    try {
      const base = start({ password: "kata-sandi-uji" });
      const body = await (await fetch(`${base}/healthz`)).json();
      expect(body.buildSha).toBe("unknown");
      expect(JSON.stringify(body)).not.toContain("leak-me-not");
    } finally {
      if (prev === undefined) delete process.env.LUMA_BUILD_SHA;
      else process.env.LUMA_BUILD_SHA = prev;
    }
  });
});
