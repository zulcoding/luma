import { describe, expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page";

describe("sweep fixes P1/P2/P3", () => {
  test("P1 toast top-center stack cap2 pause with Urungkan", () => {
    expect(APP_PAGE_HTML).toContain('id="toast-stack"');
    expect(APP_PAGE_HTML).toContain("#toast-stack{position:fixed;top:");
    expect(APP_PAGE_HTML).not.toContain("#toast{position:fixed;left:50%;bottom:");
    expect(APP_PAGE_HTML).toContain("while(stack.children.length>=2)");
    expect(APP_PAGE_HTML).toContain('t.addEventListener("mouseenter"');
    expect(APP_PAGE_HTML).toContain('t.addEventListener("focusin"');
    expect(APP_PAGE_HTML).toContain("syncPause");
    expect(APP_PAGE_HTML).toContain("--composer-height");
    expect(APP_PAGE_HTML).toContain("trackComposerHeight");
    expect(APP_PAGE_HTML).toContain("max-width:calc(100vw - 24px)"); // 390px safe
  });
  test("P1 chat search clickable hits", () => {
    expect(APP_PAGE_HTML).toContain("msg.searchHits");
    expect(APP_PAGE_HTML).toContain("data-search-hit");
    expect(APP_PAGE_HTML).toContain('action:"open_thread",actor:"user",params:{threadId:p[1]}');
    expect(APP_PAGE_HTML).toContain("searchHits:(result.data&&result.data.hits)||[]");
  });
  test("P1 summary padding + scrollIntoView expand", () => {
    expect(APP_PAGE_HTML).toContain("calc(28px + var(--composer-height,96px))");
    expect(APP_PAGE_HTML).toContain('wrap.scrollIntoView({block:"nearest"');
    expect(APP_PAGE_HTML).toContain("tc-actions");
  });
  test("P2 badge active only + optimistic stopped", () => {
    expect(APP_PAGE_HTML).toContain('a.status="dihentikan"');
    expect(APP_PAGE_HTML).toContain('tk.steps[0].status="dihentikan"');
    expect(APP_PAGE_HTML).toContain('a.status==="berjalan"||a.status==="antre"');
  });
  test("P3 single Perbesar a11y control", () => {
    const matches = APP_PAGE_HTML.match(/aria-label="Perbesar panggilan"/g) || [];
    expect(matches.length).toBe(1);
    expect(APP_PAGE_HTML).toContain('id="orb-avatar" aria-hidden="true" tabindex="-1"');
    expect(APP_PAGE_HTML).toContain('id="orb-expand" aria-label="Perbesar panggilan"');
  });
});
