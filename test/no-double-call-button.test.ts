import { describe, expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page.ts";

// Rizky: "Why call button double" — topbar Panggil pill stayed visible
// while call active alongside orb rail end-call. Hide topbar button
// during any call view; restore on end. Starter call card too.
describe("no double call button", () => {
  test("topbar Panggil hidden while call active (live class)", () => {
    expect(APP_PAGE_HTML).toContain("#panggil-btn.live{display:none}");
    // live toggled from call.active in topbar + call chrome (all views:
    // orb/panel float/split/full all go through renderCallChrome)
    expect(APP_PAGE_HTML).toContain('$("#panggil-btn").classList.toggle("live",call.active)');
  });

  test("Panggil restored on endCall", () => {
    expect(APP_PAGE_HTML).toContain('$("#panggil-btn").classList.remove("live")');
  });

  test("starter call card removed while call active, re-rendered on start", () => {
    expect(APP_PAGE_HTML).toContain('if(s.act==="call"&&call.active)return "";');
    expect(APP_PAGE_HTML).toContain("renderCallChrome();renderView();");
  });
});
