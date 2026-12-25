import { describe, expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page.ts";
import { TEST_PAGE_HTML } from "../src/test-page.ts";

// Regression: a single-escaped \n inside the app-page template literal
// emitted a literal newline into client JS, syntax-crashing the whole
// UI (blank main/sidebar/nav, no icons) while healthz stayed green.
describe("client page scripts parse", () => {
  for (const [name, html] of [
    ["app page", APP_PAGE_HTML],
    ["test page", TEST_PAGE_HTML],
  ] as const) {
    test(`${name} inline script is valid JS`, () => {
      const match = html.match(/<script>([\s\S]*)<\/script>/);
      expect(match).not.toBeNull();
      // Parse only; do not execute.
      expect(() => new Function(match![1])).not.toThrow();
    });
  }
});

test("brain action regex keeps backslash escapes in served page", () => {
  expect(APP_PAGE_HTML).toContain("luma-action\\s*");
  expect(APP_PAGE_HTML).toContain("hapus thread\\s+");
});

test("floating call window present in served page", () => {
  expect(APP_PAGE_HTML).toContain("luma_call_window_v1");
  expect(APP_PAGE_HTML).toContain('id="call-head"');
  expect(APP_PAGE_HTML).toContain('id="call-resize"');
  // Drag hint is visible text; the old aria-label on the plain #call-head
  // div was prohibited naming (ignored by AT) — see sr-semantics.test.ts.
  expect(APP_PAGE_HTML).toContain("seret untuk memindahkan");
  // Default call start is the compact floating icon; expand opens float.
  expect(APP_PAGE_HTML).toContain('view:"orb"');
  expect(APP_PAGE_HTML).toContain('setCallView("float")');
});
