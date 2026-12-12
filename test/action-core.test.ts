/**
 * Step 3 luma-action core tests: full workspace action set,
 * idempotency, optimistic-conflict, destructive classification,
 * undo snapshot restore. The core is the exact JS embedded in the
 * browser client (src/action-core.ts), evaluated here against a
 * plain state object.
 */
import { describe, expect, test } from "bun:test";
import { ACTION_CORE_JS } from "../src/action-core.ts";

interface Core {
  lumaActExecute: (state: any, act: any, env?: any) => any;
  lumaActTier: (state: any, act: any) => any;
  lumaActRestore: (state: any, snap: any) => any;
  lumaActTouch: (e: any, fields: string[], now?: number) => void;
  lumaActEnsureRevs: (state: any) => any;
  lumaActRecord: (state: any, result: any) => any;
}

const core = new Function(
  ACTION_CORE_JS +
    ";return {lumaActExecute,lumaActTier,lumaActRestore,lumaActTouch," +
    "lumaActEnsureRevs,lumaActRecord};",
)() as Core;

let seq = 0;
const uid = (p: string) => `${p}-test-${++seq}`;
const env = (confirmed = false) => ({ now: 1_700_000_000_000, uid, confirmed });

function freshState(): any {
  return core.lumaActEnsureRevs({
    spaces: [
      { id: "sp-kerja", name: "Kerja" },
      { id: "sp-pribadi", name: "Pribadi" },
    ],
    groups: [
      { id: "gr-rencana", spaceId: "sp-pribadi", name: "Rencana" },
      { id: "gr-kosong", spaceId: "sp-pribadi", name: "Kosong" },
    ],
    threads: [
      {
        id: "th-jadwal",
        spaceId: "sp-pribadi",
        groupId: "gr-rencana",
        title: "Jadwal hari ini",
        pinned: false,
        updatedAt: 1,
        messages: [
          { id: "m1", role: "user", text: "Cek jadwal", ts: 1 },
          {
            id: "m2",
            role: "luma",
            text: "",
            ts: 2,
            transcript: {
              turns: [
                { speaker: "Anda", text: "halo luma", atSec: 1 },
                { speaker: "Luma", text: "halo juga", atSec: 3 },
              ],
            },
          },
        ],
      },
      {
        id: "th-belanja",
        spaceId: "sp-pribadi",
        groupId: null,
        title: "Belanja mingguan",
        pinned: true,
        updatedAt: 2,
        messages: [{ id: "m3", role: "luma", text: "daftar belanja", ts: 3 }],
      },
    ],
    tasks: [
      {
        id: "task-1",
        title: "Laporan mingguan",
        createdAt: 1,
        steps: [
          { id: "s1", title: "Kumpulkan", status: "selesai", progress: 100 },
          { id: "s2", title: "Tulis", status: "menunggu", progress: 0 },
        ],
      },
    ],
    studio: {
      docs: [
        {
          id: "doc-1",
          title: "Proposal",
          sections: [{ id: "sec1", heading: "Isi", body: "awal" }],
          annotations: [],
        },
      ],
      decks: [],
      visuals: [],
    },
    prefs: {
      activeSpaceId: "sp-pribadi",
      activeThreadId: "th-jadwal",
      view: "chat",
    },
  });
}

const run = (state: any, action: string, params: any, extra: any = {}) =>
  core.lumaActExecute(
    state,
    {
      action,
      requestId: extra.requestId ?? uid("req"),
      actor: extra.actor ?? "glm",
      params,
      baseRevision: extra.baseRevision,
    },
    env(extra.confirmed),
  );

describe("thread actions", () => {
  test("pin/unpin by case-insensitive name, rev bumps", () => {
    const s = freshState();
    const out = run(s, "pin_thread", { threadName: "jadwal hari ini" });
    expect(out.result.ok).toBe(true);
    expect(s.threads[0].pinned).toBe(true);
    expect(s.threads[0].rev).toBe(1);
    expect(out.tier).toBe("write");
    expect(out.undo).not.toBeNull();
    const out2 = run(s, "unpin_thread", { threadId: "th-jadwal" });
    expect(out2.result.ok).toBe(true);
    expect(s.threads[0].pinned).toBe(false);
    expect(s.threads[0].rev).toBe(2);
  });

  test("move_thread to group, to Tanpa grup, across space", () => {
    const s = freshState();
    expect(
      run(s, "move_thread", { threadName: "Belanja mingguan", groupName: "Rencana" })
        .result.ok,
    ).toBe(true);
    expect(s.threads[1].groupId).toBe("gr-rencana");
    expect(
      run(s, "move_thread", { threadId: "th-belanja", groupName: null }).result.ok,
    ).toBe(true);
    expect(s.threads[1].groupId).toBeNull();
    expect(
      run(s, "move_thread", { threadId: "th-belanja", spaceName: "Kerja" }).result
        .ok,
    ).toBe(true);
    expect(s.threads[1].spaceId).toBe("sp-kerja");
    expect(s.threads[1].groupId).toBeNull();
  });

  test("reply_thread posts Luma message into named thread", () => {
    const s = freshState();
    const out = run(s, "reply_thread", {
      threadName: "Belanja mingguan",
      text: "Jangan lupa kopi.",
    });
    expect(out.result.ok).toBe(true);
    const th = s.threads[1];
    expect(th.messages[th.messages.length - 1].text).toBe("Jangan lupa kopi.");
    expect(th.messages[th.messages.length - 1].role).toBe("luma");
  });

  test("create_thread in group with firstMessage, opens created thread", () => {
    const s = freshState();
    const out = run(
      s,
      "create_thread",
      { title: "Baru", groupName: "Rencana", firstMessage: "Halo" },
      { actor: "pi" },
    );
    expect(out.result.ok).toBe(true);
    const nt = s.threads.find((t: any) => t.id === out.result.entityId);
    expect(nt.groupId).toBe("gr-rencana");
    expect(nt.messages[0].text).toBe("Halo");
    expect(s.prefs.activeThreadId).toBe(out.result.entityId);
    expect(s.prefs.activeSpaceId).toBe(nt.spaceId);
    expect(s.prefs.view).toBe("chat");
  });

  test("ambiguous + not_found name resolution", () => {
    const s = freshState();
    s.threads.push({ ...s.threads[1], id: "th-dup", messages: [] });
    const amb = run(s, "pin_thread", { threadName: "Belanja mingguan" });
    expect(amb.result.ok).toBe(false);
    expect(amb.result.reason).toBe("ambiguous");
    const nf = run(s, "pin_thread", { threadName: "Tidak ada" });
    expect(nf.result.reason).toBe("not_found");
  });
});

describe("destructive classification + confirm gate", () => {
  test("delete_thread/space destructive, delete_group only when non-empty", () => {
    const s = freshState();
    expect(core.lumaActTier(s, { action: "delete_thread", params: {} }).tier).toBe(
      "destructive",
    );
    expect(
      core.lumaActTier(s, { action: "delete_space", params: { spaceName: "Kerja" } })
        .tier,
    ).toBe("destructive");
    expect(
      core.lumaActTier(s, { action: "delete_group", params: { groupName: "Rencana" } })
        .tier,
    ).toBe("destructive");
    expect(
      core.lumaActTier(s, { action: "delete_group", params: { groupName: "Kosong" } })
        .tier,
    ).toBe("write");
    expect(core.lumaActTier(s, { action: "search_workspace", params: {} }).tier).toBe(
      "read",
    );
    expect(core.lumaActTier(s, { action: "pin_thread", params: {} }).tier).toBe(
      "write",
    );
    expect(core.lumaActTier(s, { action: "ngawur", params: {} }).tier).toBe("unknown");
  });

  test("unconfirmed destructive mutates nothing; confirmed executes with impact", () => {
    const s = freshState();
    const tier = core.lumaActTier(s, {
      action: "delete_thread",
      params: { threadName: "Jadwal hari ini" },
    });
    expect(tier.impact.join(" ")).toContain("2 pesan");
    const denied = run(s, "delete_thread", { threadName: "Jadwal hari ini" });
    expect(denied.needsConfirm).toBe(true);
    expect(denied.result.reason).toBe("perlu_konfirmasi");
    expect(s.threads.length).toBe(2);
    const okOut = run(
      s,
      "delete_thread",
      { threadName: "Jadwal hari ini" },
      { confirmed: true },
    );
    expect(okOut.result.ok).toBe(true);
    expect(s.threads.length).toBe(1);
    expect(s.prefs.activeThreadId).toBe("th-belanja");
  });

  test("delete_space moves threads, last space refused", () => {
    const s = freshState();
    const out = run(s, "delete_space", { spaceName: "Pribadi" }, { confirmed: true });
    expect(out.result.ok).toBe(true);
    expect(s.spaces.length).toBe(1);
    expect(s.threads.every((t: any) => t.spaceId === "sp-kerja")).toBe(true);
    expect(s.threads.every((t: any) => t.groupId === null)).toBe(true);
    const last = run(s, "delete_space", { spaceName: "Kerja" }, { confirmed: true });
    expect(last.result.ok).toBe(false);
    expect(last.result.reason).toBe("invalid");
  });

  test("delete_group non-empty ungroups threads", () => {
    const s = freshState();
    const out = run(s, "delete_group", { groupName: "Rencana" }, { confirmed: true });
    expect(out.result.ok).toBe(true);
    expect(s.groups.some((g: any) => g.id === "gr-rencana")).toBe(false);
    expect(s.threads[0].groupId).toBeNull();
  });
});

describe("group/space/task/studio actions", () => {
  test("create/rename group + space, duplicates refused", () => {
    const s = freshState();
    expect(run(s, "create_group", { name: "Ide" }).result.ok).toBe(true);
    expect(run(s, "create_group", { name: "ide" }).result.reason).toBe("invalid");
    expect(
      run(s, "rename_group", { groupName: "Ide", name: "Gagasan" }).result.ok,
    ).toBe(true);
    expect(run(s, "create_space", { name: "Arsip" }).result.ok).toBe(true);
    expect(
      run(s, "rename_space", { spaceName: "Arsip", name: "Gudang" }).result.ok,
    ).toBe(true);
    expect(s.spaces.some((x: any) => x.name === "Gudang")).toBe(true);
  });

  test("create/update/cancel task", () => {
    const s = freshState();
    const created = run(s, "create_task", {
      title: "Belanja",
      steps: ["Daftar", { title: "Pasar", detail: "pagi" }],
    });
    expect(created.result.ok).toBe(true);
    const task = s.tasks.find((t: any) => t.id === created.result.entityId);
    expect(task.steps.length).toBe(2);
    const upd = run(s, "update_task", {
      taskTitle: "Belanja",
      stepIndex: 0,
      status: "selesai",
    });
    expect(upd.result.ok).toBe(true);
    expect(task.steps[0].progress).toBe(100);
    const cancel = run(s, "cancel_task", { taskTitle: "Belanja" });
    expect(cancel.result.ok).toBe(true);
    expect(task.steps[1].status).toBe("dihentikan");
    expect(
      run(s, "update_task", { taskTitle: "Belanja", status: "ngawur" }).result
        .reason,
    ).toBe("invalid");
  });

  test("create/edit studio doc + item kinds", () => {
    const s = freshState();
    const created = run(s, "create_studio_doc", {
      title: "Catatan",
      body: "Pembuka\nisi pembuka\n\nPenutup\nisi penutup",
    });
    expect(created.result.ok).toBe(true);
    const doc = s.studio.docs.find((d: any) => d.id === created.result.entityId);
    expect(doc.sections.length).toBe(2);
    expect(doc.sections[0].heading).toBe("Pembuka");
    const edited = run(s, "edit_studio_doc", {
      itemTitle: "Catatan",
      patch: { title: "Catatan v2", body: "Isi baru saja" },
    });
    expect(edited.result.ok).toBe(true);
    expect(doc.title).toBe("Catatan v2");
    expect(doc.sections[0].body).toBe("Isi baru saja");
    const deck = run(s, "create_studio_item", {
      kind: "slides",
      title: "Deck",
      body: "Slide satu\nisi\n\nSlide dua\nisi",
    });
    expect(deck.result.ok).toBe(true);
    expect(s.studio.decks[0].slides.length).toBe(2);
  });
});

describe("read actions", () => {
  test("search hits threads + studio + tasks with snippets", () => {
    const s = freshState();
    const out = run(s, "search_workspace", { query: "jadwal" });
    expect(out.result.ok).toBe(true);
    expect(out.tier).toBe("read");
    expect(out.undo).toBeNull();
    const hits = out.result.data.hits;
    expect(hits.some((h: any) => h.id === "th-jadwal")).toBe(true);
    const prop = run(s, "search_workspace", { query: "proposal" });
    expect(prop.result.data.hits[0].kind).toBe("studio");
  });

  test("summarize + read_transcript", () => {
    const s = freshState();
    const sum = run(s, "summarize_thread", { threadName: "Jadwal hari ini" });
    expect(sum.result.ok).toBe(true);
    expect(sum.result.data.messageCount).toBe(2);
    const tr = run(s, "read_transcript", { threadId: "th-jadwal" });
    expect(tr.result.ok).toBe(true);
    expect(tr.result.data.turns.length).toBe(2);
    const none = run(s, "read_transcript", { threadId: "th-belanja" });
    expect(none.result.reason).toBe("not_found");
  });
});

describe("idempotency, conflict, undo", () => {
  test("repeated requestId returns cached result, mutates once", () => {
    const s = freshState();
    const first = run(s, "create_group", { name: "Sekali" }, { requestId: "req-dup" });
    const second = run(s, "create_group", { name: "Sekali" }, { requestId: "req-dup" });
    expect(first.result.ok).toBe(true);
    expect(second.result.duplicate).toBe(true);
    expect(second.result.entityId).toBe(first.result.entityId);
    expect(s.groups.filter((g: any) => g.name === "Sekali").length).toBe(1);
  });

  test("denied result recorded in ledger stays denied on replay", () => {
    const s = freshState();
    core.lumaActRecord(s, {
      requestId: "req-denied",
      ok: false,
      reason: "denied",
      summary: "Aksi dibatalkan pengguna.",
    });
    const replay = run(
      s,
      "delete_thread",
      { threadId: "th-jadwal" },
      { requestId: "req-denied", confirmed: true },
    );
    expect(replay.result.ok).toBe(false);
    expect(replay.result.reason).toBe("denied");
    expect(s.threads.length).toBe(2);
  });

  test("stale baseRevision on same field conflicts, user value kept", () => {
    const s = freshState();
    const th = s.threads[0];
    const seenRev = th.rev;
    // User renames meanwhile (UI path touches rev + field).
    th.title = "Judul pengguna";
    core.lumaActTouch(th, ["title"], Date.now());
    const out = run(
      s,
      "rename_thread",
      { threadId: "th-jadwal", title: "Judul agen" },
      { baseRevision: seenRev },
    );
    expect(out.result.ok).toBe(false);
    expect(out.result.reason).toBe("conflict");
    expect(th.title).toBe("Judul pengguna");
  });

  test("stale baseRevision on different field applies cleanly", () => {
    const s = freshState();
    const th = s.threads[0];
    const seenRev = th.rev;
    th.title = "Judul pengguna";
    core.lumaActTouch(th, ["title"], Date.now());
    const out = run(
      s,
      "pin_thread",
      { threadId: "th-jadwal" },
      { baseRevision: seenRev },
    );
    expect(out.result.ok).toBe(true);
    expect(th.pinned).toBe(true);
    expect(th.title).toBe("Judul pengguna");
  });

  test("undo snapshot restores exact before-state, ledger preserved", () => {
    const s = freshState();
    const out = run(
      s,
      "move_thread",
      { threadId: "th-belanja", groupName: "Rencana" },
      { requestId: "req-undo" },
    );
    expect(out.result.ok).toBe(true);
    expect(s.threads[1].groupId).toBe("gr-rencana");
    core.lumaActRestore(s, out.undo);
    expect(s.threads[1].groupId).toBeNull();
    // Ledger survives undo: replaying the same requestId is a no-op.
    const replay = run(
      s,
      "move_thread",
      { threadId: "th-belanja", groupName: "Rencana" },
      { requestId: "req-undo" },
    );
    expect(replay.result.duplicate).toBe(true);
    expect(s.threads[1].groupId).toBeNull();
  });

  test("reorganize ops sequence; delete inside is destructive", () => {
    const s = freshState();
    const tier = core.lumaActTier(s, {
      action: "reorganize_workspace",
      params: {
        ops: [{ action: "delete_thread", params: { threadId: "th-belanja" } }],
      },
    });
    expect(tier.tier).toBe("destructive");
    const out = run(s, "reorganize_workspace", {
      ops: [
        { action: "create_group", params: { name: "Proyek" } },
        {
          action: "move_thread",
          params: { threadId: "th-belanja", groupName: "Proyek" },
        },
        { action: "pin_thread", params: { threadId: "th-jadwal" } },
      ],
    });
    expect(out.result.ok).toBe(true);
    expect(s.threads[1].groupId).not.toBeNull();
    expect(s.threads[0].pinned).toBe(true);
  });
});

describe("agent reply/search/pin/categorize (Rizky regression)", () => {
  test("reply_thread without threadName replies to active thread (brain prompt: tanpa threadName = thread saat ini)", () => {
    const s = freshState();
    const out = run(s, "reply_thread", { text: "Siap, ini balasannya." });
    expect(out.result.ok).toBe(true);
    const th = s.threads[0];
    expect(th.messages[th.messages.length - 1].text).toBe("Siap, ini balasannya.");
    expect(th.messages[th.messages.length - 1].role).toBe("luma");
    expect(th.updatedAt).toBe(1_700_000_000_000);
  });

  test("reply_thread by unique partial name + message alias", () => {
    const s = freshState();
    const out = run(s, "reply_thread", {
      threadName: "Belanja",
      message: "Kopi ditambahkan.",
    });
    expect(out.result.ok).toBe(true);
    const th = s.threads[1];
    expect(th.messages[th.messages.length - 1].text).toBe("Kopi ditambahkan.");
  });

  test("search finds thread by message keyword, returns id+title+snippet; reply+pin by found id", () => {
    const s = freshState();
    const found = run(s, "search_workspace", { query: "daftar belanja" });
    expect(found.result.ok).toBe(true);
    const hit = found.result.data.hits.find((h: any) => h.kind === "thread");
    expect(hit.id).toBe("th-belanja");
    expect(hit.title).toBe("Belanja mingguan");
    expect(hit.snippet).toContain("daftar belanja");
    const byTitle = run(s, "search_workspace", { query: "jadwal" });
    expect(
      byTitle.result.data.hits.some((h: any) => h.id === "th-jadwal"),
    ).toBe(true);
    const rep = run(
      s,
      "reply_thread",
      { threadId: hit.id, text: "Sudah saya cek." },
      { actor: "pi" },
    );
    expect(rep.result.ok).toBe(true);
    const pin = run(s, "pin_thread", { threadId: hit.id }, { actor: "pi" });
    expect(pin.result.ok).toBe(true);
    expect(s.threads[1].pinned).toBe(true);
    const pinByName = run(s, "unpin_thread", { threadName: "Belanja" });
    expect(pinByName.result.ok).toBe(true);
    expect(s.threads[1].pinned).toBe(false);
  });

  test("categorize: move_thread to missing group auto-creates it (single brain action)", () => {
    const s = freshState();
    const out = run(s, "move_thread", {
      threadName: "Belanja mingguan",
      groupName: "Kebutuhan Rumah",
    });
    expect(out.result.ok).toBe(true);
    const g = s.groups.find((x: any) => x.name === "Kebutuhan Rumah");
    expect(g).toBeTruthy();
    expect(s.threads[1].groupId).toBe(g.id);
    expect(g.spaceId).toBe(s.threads[1].spaceId);
  });

  test("categorize Pi flow: search -> create_group -> move by id", () => {
    const s = freshState();
    const hit = run(s, "search_workspace", { query: "jadwal" }).result.data
      .hits[0];
    const cg = run(s, "create_group", { name: "Produktivitas" }, { actor: "pi" });
    expect(cg.result.ok).toBe(true);
    const mv = run(
      s,
      "move_thread",
      { threadId: hit.id, groupName: "Produktivitas" },
      { actor: "pi" },
    );
    expect(mv.result.ok).toBe(true);
    expect(s.threads[0].groupId).toBe(cg.result.entityId);
  });
});

test("reply prefix name beats substring clutter", () => {
  const state = freshState();
  state.threads.push({ id: "t-clutter", title: "hapus thread Belanja mingguan", spaceId: "s1", groupId: null, pinned: false, messages: [], updatedAt: 1 });
  const r = run(state, "reply_thread", { threadName: "Belanja", text: "beli kopi juga ya" });
  expect(r.result.ok).toBe(true);
  const t = state.threads.find((x: any) => x.title === "Belanja mingguan");
  expect(t.messages.some((m: any) => m.text.includes("beli kopi"))).toBe(true);
});
