import { describe, expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page.ts";

/* Extract the exact served summary function and evaluate it. */
function loadSummary(): (turns: any[]) => string {
  const m = APP_PAGE_HTML.match(
    /function callSummaryText\(turns\)\{[\s\S]*?\n\}/,
  );
  if (!m) throw new Error("callSummaryText not in served page");
  return new Function(m[0] + ";return callSummaryText;")();
}

describe("Dot-style call summary item", () => {
  test("summary: intent + actions + outcome, Bahasa Indonesia", () => {
    const f = loadSummary();
    const s = f([
      { speaker: "Luma", text: "Halo! Ada yang bisa saya bantu?" },
      { speaker: "Anda", text: "Tolong buat thread baru dan pin thread Belanja" },
      { speaker: "Luma", text: "Sudah saya buat dan sematkan." },
    ]);
    expect(s).toContain("Anda meminta: Tolong buat thread baru");
    expect(s).toContain("membuat thread");
    expect(s).toContain("menyematkan thread");
    expect(s).toContain("Luma: Sudah saya buat");
  });

  test("summary: greeting-only and empty calls", () => {
    const f = loadSummary();
    expect(f([])).toContain("tanpa percakapan");
    expect(
      f([{ speaker: "Luma", text: "Halo, apa kabar?" }]),
    ).toContain("Luma menyapa");
  });

  test("summary truncates long turns", () => {
    const f = loadSummary();
    const s = f([
      { speaker: "Anda", text: "x".repeat(300) },
      { speaker: "Luma", text: "y".repeat(300) },
    ]);
    expect(s.length).toBeLessThan(280);
    expect(s).toContain("…");
  });

  test("served item: header, collapse, dedupe markers", () => {
    expect(APP_PAGE_HTML).toContain("Panggilan berakhir");
    expect(APP_PAGE_HTML).toContain("tc-summary");
    expect(APP_PAGE_HTML).toContain("aria-expanded");
    expect(APP_PAGE_HTML).toContain("Salin transkrip");
    expect(APP_PAGE_HTML).toContain("m.transcript.callId===call.callId");
    expect(APP_PAGE_HTML).toContain("summary:callSummaryText(finalTurns)");
    /* served regex keeps its backslash escape */
    expect(APP_PAGE_HTML).toContain("replace(/\\s+/g");
    /* monochrome: no Dot blue */
    expect(APP_PAGE_HTML).not.toContain("#1da1f2");
  });
});
