import { describe, expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page.ts";

/* Extract the exact served summary function and evaluate it. */
function loadSummary(): (turns: any[], actions?: any[]) => string {
  const m = APP_PAGE_HTML.match(
    /function callSummaryText\(turns,actions\)\{[\s\S]*?\n\}/,
  );
  if (!m) throw new Error("callSummaryText not in served page");
  return new Function(m[0] + ";return callSummaryText;")();
}

describe("Dot-style call summary item", () => {
  test("summary: intent + successful actions + outcome, Bahasa Indonesia", () => {
    const f = loadSummary();
    const s = f(
      [
        { speaker: "Luma", text: "Halo! Ada yang bisa saya bantu?" },
        { speaker: "Anda", text: "Tolong buat thread baru dan pin thread Belanja" },
        { speaker: "Luma", text: "Sudah saya buat dan sematkan." },
      ],
      ["Thread 'Belanja' dibuat.", "Thread 'Belanja' disematkan."],
    );
    expect(s).toContain("Anda meminta: Tolong buat thread baru");
    expect(s).toContain("Aksi selesai: Thread 'Belanja' dibuat; Thread 'Belanja' disematkan.");
    expect(s).toContain("Luma: Sudah saya buat");
  });

  test("summary: no action claim from transcript words alone (Dot P2)", () => {
    const f = loadSummary();
    // Negative request, cancelled confirm, failed action: none of
    // these record a successful result, so actions stays empty.
    for (const text of [
      "Jangan hapus thread ini",
      "Hapus thread Belanja",
      "Tolong pin dan buat thread baru lalu jalankan agen riset",
    ]) {
      const s = f(
        [
          { speaker: "Anda", text },
          { speaker: "Luma", text: "Baik." },
        ],
        [],
      );
      expect(s).not.toContain("Aksi");
      expect(s).not.toContain("menghapus");
    }
    // No actions argument at all (legacy transcript cards) is safe.
    expect(
      f([{ speaker: "Anda", text: "Jangan hapus thread ini" }]),
    ).not.toContain("Aksi");
    // Duplicate successful summaries collapse to one entry.
    const s = f(
      [{ speaker: "Anda", text: "Pin thread Belanja" }],
      ["Thread 'Belanja' disematkan.", "Thread 'Belanja' disematkan."],
    );
    expect(s.match(/disematkan/g)?.length).toBe(1);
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
    expect(APP_PAGE_HTML).toContain("summary:callSummaryText(finalTurns,call.actions)");
    /* only successful non-duplicate voice results are recorded */
    expect(APP_PAGE_HTML).toContain("if(result.ok&&!result.duplicate&&call.active)");
    expect(APP_PAGE_HTML).toContain("call.actions.push(result.summary||act.action)");
    /* served regex keeps its backslash escape */
    expect(APP_PAGE_HTML).toContain("replace(/\\s+/g");
    /* monochrome: no Dot blue */
    expect(APP_PAGE_HTML).not.toContain("#1da1f2");
  });
});
