import { describe, expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page.ts";

/* Extract the exact served pure clamp and evaluate it. */
function loadClamp(): (
  x: number, y: number, w: number, h: number,
  b: { left: number; top: number; right: number; bottom: number },
) => { x: number; y: number } {
  const m = APP_PAGE_HTML.match(
    /function orbClampPos\(x,y,w,h,b\)\{[\s\S]*?\n\}/,
  );
  if (!m) throw new Error("orbClampPos not in served page");
  return new Function(m[0] + ";return orbClampPos;")();
}
function loadSummary(): (turns: any[], actions?: any[]) => string {
  const m = APP_PAGE_HTML.match(
    /function callSummaryText\(turns,actions\)\{[\s\S]*?\n\}/,
  );
  if (!m) throw new Error("callSummaryText not in served page");
  return new Function(m[0] + ";return callSummaryText;")();
}

/* Combined cluster footprint: 56 wide, ~212 tall. */
const W = 56, H = 212;

describe("orb safe-zone clamp (visual sweep blocking fix)", () => {
  test("390x500 keyboard shrink: stays above composer+nav", () => {
    const f = loadClamp();
    // Composer top at 500-139=361 is the safe-zone ceiling.
    const p = f(330, 400, W, H, { left: 0, top: 0, right: 390, bottom: 361 });
    expect(p.y + H).toBeLessThanOrEqual(361 - 8);
    expect(p.x + W).toBeLessThanOrEqual(390 - 4);
  });

  test("900x500 and 320x568: bottom above safe ceiling", () => {
    const f = loadClamp();
    for (const [vw, ceiling] of [[900, 361], [320, 429]] as const) {
      const p = f(vw, 9999, W, H, { left: 0, top: 0, right: vw, bottom: ceiling });
      expect(p.y + H).toBeLessThanOrEqual(ceiling - 8);
      expect(p.x).toBe(vw - W - 4);
    }
  });

  test("drag to bottom-right / persisted bad pos re-clamped", () => {
    const f = loadClamp();
    // Sweep check 4: dragged+persisted pos covering composer on 390x844.
    const p = f(330, 690, W, H, { left: 0, top: 0, right: 390, bottom: 705 });
    expect(p.y + H).toBeLessThanOrEqual(705 - 8);
  });

  test("visualViewport offset (keyboard) respected", () => {
    const f = loadClamp();
    const p = f(330, 600, W, H, { left: 0, top: 120, right: 390, bottom: 500 });
    expect(p.y).toBeGreaterThanOrEqual(124);
    expect(p.y + H).toBeLessThanOrEqual(500 - 8);
  });

  test("inside safe zone: position untouched", () => {
    const f = loadClamp();
    expect(f(100, 100, W, H, { left: 0, top: 0, right: 390, bottom: 705 }))
      .toEqual({ x: 100, y: 100 });
  });

  test("keyboard open then close: preferred spot returns (Dot P3)", () => {
    const f = loadClamp();
    // Preferred spot low on a tall viewport; clamp is display-only,
    // so the same preferred input is reused after each resize.
    const pref = { x: 330, y: 620 };
    const tall = { left: 0, top: 0, right: 390, bottom: 705 };
    const keyboard = { left: 0, top: 0, right: 390, bottom: 361 };
    expect(f(pref.x, pref.y, W, H, tall).y).toBe(485); // lifted above nav
    const lifted = f(pref.x, pref.y, W, H, keyboard);
    expect(lifted.y + H).toBeLessThanOrEqual(361 - 8);
    // Keyboard closes: clamping the untouched preference restores
    // the tall-viewport display position, not the lifted one.
    expect(f(pref.x, pref.y, W, H, tall).y).toBe(485);
    expect(pref).toEqual({ x: 330, y: 620 });
  });

  test("served wiring: safe bounds, visualViewport, ResizeObserver", () => {
    expect(APP_PAGE_HTML).toContain("function orbSafeBounds()");
    expect(APP_PAGE_HTML).toContain('"#composer-wrap","#bottom-nav"');
    expect(APP_PAGE_HTML).toContain("window.visualViewport.addEventListener(\"resize\",reclamp)");
    expect(APP_PAGE_HTML).toContain("window.visualViewport.addEventListener(\"scroll\",reclamp)");
    expect(APP_PAGE_HTML).toContain("new ResizeObserver(reclamp)");
    expect(APP_PAGE_HTML).toContain("orbClampPos(orbPref.x,orbPref.y,w,h,orbSafeBounds())");
    // Preferred position is separate from clamped display coords:
    // drag/save use orbPref, clampOrb never overwrites it.
    expect(APP_PAGE_HTML).toContain("var orbPref=null;");
    expect(APP_PAGE_HTML).toContain("orbPref={x:drag.left+dx,y:drag.top+dy}");
    expect(APP_PAGE_HTML).toContain("JSON.stringify({x:orbPref.x,y:orbPref.y})");
    // placeOrb re-clamps persisted/default positions.
    expect(APP_PAGE_HTML).toContain("Persisted positions are re-clamped");
  });
});

describe("minor sweep fixes", () => {
  test("summary: no double period", () => {
    const f = loadSummary();
    const s = f([
      { speaker: "Anda", text: "Cek jadwal hari ini." },
      { speaker: "Luma", text: "Baik, kita berhenti di situ." },
    ]);
    expect(s).not.toContain("..");
    expect(s).toContain("berhenti di situ.");
    const g = f([{ speaker: "Luma", text: "Halo! Ada yang bisa saya bantu?" }]);
    expect(g).not.toContain("?.");
    expect(g).not.toContain("..");
  });

  test("summary card header: nowrap + 44px tap target", () => {
    expect(APP_PAGE_HTML).toContain("white-space:nowrap;min-height:44px");
    expect(APP_PAGE_HTML).toContain("class='tc-spacer'");
  });

  test("combined cluster: avatar in rail, timer badge, drag whole", () => {
    expect(APP_PAGE_HTML).toContain("#orb{position:fixed");
    expect(APP_PAGE_HTML).toContain("flex-direction:column;align-items:center;gap:2px;width:56px");
    expect(APP_PAGE_HTML).toContain('orb.addEventListener("pointerdown"');
    expect(APP_PAGE_HTML).toContain("suppressAvatarClick");
  });
});
