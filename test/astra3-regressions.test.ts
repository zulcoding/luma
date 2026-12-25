import { expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page";

// Run the served script, with only browser I/O and time faked. In particular,
// the action core, confirm button, composer and chat renderer are real.
const script = APP_PAGE_HTML.match(/<script>([\s\S]*?)<\/script>/)![1]
  .replace(/\binit\(\);\s*$/, "");
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const origin = "th-jadwal";
const other = "th-belanja";
const spawn = 'Saya jalankan.\n~~~luma-action\n{"action":"spawn_agent","task":"Check report"}\n~~~';

class Element extends EventTarget {
  innerHTML = "";
  value = "";
  style = { display: "" };
  classList = { add() {}, remove() {}, toggle() {} };
  onclick?: () => void;
  querySelector() { return null; }
  querySelectorAll() { return []; }
  setAttribute() {}
  removeAttribute() {}
  focus() {}
}

function client() {
  const nodes = new Map<string, Element>();
  function node(selector: string) {
    if (!nodes.has(selector)) nodes.set(selector, new Element());
    return nodes.get(selector)!;
  }
  const pending = new Map<number, () => void>();
  let timerId = 0;
  const requests: {
    path: string; method: string; signal?: AbortSignal;
    respond(data: unknown): void;
  }[] = [];
  const streams = new Map<string, Stream>();
  class Stream {
    onmessage?: (event: { data: string; lastEventId: string }) => void;
    id = 0;
    constructor(path: string) { streams.set(path, this); }
    close() {}
    emit(data: object) {
      this.onmessage!({ data: JSON.stringify(data), lastEventId: String(++this.id) });
    }
  }
  const window = new EventTarget();
  let saved = "";
  const stubs = {
    window,
    document: Object.assign(new EventTarget(), { querySelector: node, documentElement: { dataset: {} } }),
    localStorage: { getItem: () => null, setItem: (_key: string, json: string) => { saved = json; } },
    requestAnimationFrame: () => {},
    setTimeout: (fn: () => void) => { pending.set(++timerId, fn); return timerId; },
    clearTimeout: (id: number) => pending.delete(id),
    // Timer ticks are cosmetic; tests advance only subtask completions.
    setInterval: () => ++timerId,
    clearInterval: () => {},
    EventSource: Stream,
    fetch: (path: string, { method = "GET", signal }: RequestInit = {}) => new Promise(resolve => {
      requests.push({ path, method, signal: signal ?? undefined, respond(data) {
        // Deliberately allow a response to settle after abort, exercising the
        // continuation guard independently of browser fetch cancellation.
        resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
      } });
    }),
  };
  const app = new Function(...Object.keys(stubs), script + `
    renderSidebar=function(){};renderTopbar=function(){};toast=function(){};
    wireComposer();
    return { executeWorkspaceAction, openThread, refreshLiveAgents,
      thread:threadById, state:function(){return state;} };
  `)(...Object.values(stubs));
  return {
    ...app, node, requests, streams,
    advanceSubtasks() {
      while (pending.size) {
        const [id, cb] = pending.entries().next().value!;
        pending.delete(id);
        cb();
      }
    },
    send(text: string) {
      node("#composer-input").value = text;
      node("#send-btn").onclick!();
    },
    card(id = origin) { return app.thread(id).messages.at(-1); },
    savedCard(id = origin) {
      return JSON.parse(saved).threads.find((t: { id: string }) => t.id === id).messages.at(-1);
    },
    replaceState(snapshot: object) {
      window.dispatchEvent(Object.assign(new Event("storage"), {
        key: "luma_state_v1", newValue: JSON.stringify(snapshot),
      }));
    },
  };
}

test("delete confirmation still targets the thread shown after navigation", async () => {
  const c = client();
  const action = c.executeWorkspaceAction({ action: "delete_thread" });
  expect(c.node("#modal").innerHTML).toContain("Jadwal hari ini");
  c.openThread(other);
  c.node("#confirm-ok").onclick!();
  expect(await action).toMatchObject({ ok: true, entityId: origin });
  expect(c.thread(origin)).toBeNull();
  expect(c.thread(other)).not.toBeNull();
  expect(c.state().prefs.activeThreadId).toBe(other);
});

test("delete by name cannot retarget if a different thread later matches", async () => {
  const c = client();
  const action = c.executeWorkspaceAction({ action: "delete_thread", params: { threadName: "Jadwal" } });
  expect(c.node("#modal").innerHTML).toContain("Jadwal hari ini");
  await c.executeWorkspaceAction({ action: "rename_thread", params: { threadId: origin, title: "Renamed" } });
  await c.executeWorkspaceAction({ action: "rename_thread", params: { threadId: other, title: "Jadwal bulan depan" } });
  c.node("#confirm-ok").onclick!();
  expect(await action).toMatchObject({ ok: true, entityId: origin });
  expect(c.thread(other).title).toBe("Jadwal bulan depan");
});

test("batched delete stays bound to the active thread shown before navigation", async () => {
  const c = client();
  const action = c.executeWorkspaceAction({ action: "reorganize_workspace", params: {
    ops: [{ action: "delete_thread", params: {} }],
  } });
  const dialog = c.node("#modal").innerHTML;
  c.openThread(other);
  c.node("#confirm-ok").onclick!();
  expect(await action).toMatchObject({ ok: true, entityId: origin });
  expect(c.thread(origin)).toBeNull();
  expect(c.thread(other)).not.toBeNull();
  expect(dialog).toContain("Jadwal hari ini");
});

test("nested batches require confirmation and bind flat name-based deletes before earlier ops run", async () => {
  const c = client();
  const action = c.executeWorkspaceAction({ action: "reorganize_workspace", params: {
    ops: [{ action: "reorganize_workspace", ops: [
      { action: "rename_thread", threadId: origin, title: "Renamed" },
      { action: "rename_thread", threadId: other, title: "Jadwal bulan depan" },
      { action: "delete_thread", thread: "Jadwal" },
    ] }],
  } });
  expect(c.thread(origin)?.title).toBe("Jadwal hari ini");
  expect(c.node("#modal").innerHTML).toContain("Jadwal hari ini");
  c.node("#confirm-ok").onclick!();
  expect((await action).ok).toBe(true);
  expect(c.thread(origin)).toBeNull();
  expect(c.thread(other).title).toBe("Jadwal bulan depan");
});

test("a batched delete does not fall back when its bound thread disappears", async () => {
  const c = client();
  const action = c.executeWorkspaceAction({ action: "reorganize_workspace", params: {
    ops: [{ action: "delete_thread", threadName: "Jadwal" }],
  } });
  const snapshot = structuredClone(c.state());
  snapshot.threads = snapshot.threads.filter((thread: { id: string }) => thread.id !== origin);
  snapshot.threads.find((thread: { id: string }) => thread.id === other).title = "Jadwal hari ini";
  c.replaceState(snapshot);
  c.node("#confirm-ok").onclick!();
  expect((await action).ok).toBe(false);
  expect(c.thread(other).title).toBe("Jadwal hari ini");
});

test("a batched delete with no resolvable target fails before any operation runs", async () => {
  const c = client();
  const action = c.executeWorkspaceAction({ action: "reorganize_workspace", params: {
    ops: [
      { action: "rename_thread", threadId: other, title: "New target" },
      { action: "delete_thread", threadName: "New target" },
    ],
  } });
  expect(c.node("#confirm-ok").onclick).toBeUndefined();
  expect(await action).toMatchObject({ ok: false, reason: "not_found" });
  expect(c.thread(other).title).toBe("Belanja mingguan");
});

test("composer Stop while waiting for chat prevents a late spawn", async () => {
  const c = client();
  c.send("Check report");
  c.advanceSubtasks();
  expect(c.node("#stop-btn").style.display).toBe("flex");
  expect(c.requests.map(r => r.path)).toEqual(["/api/chat"]);
  const brain = c.requests[0];
  c.node("#stop-btn").onclick!();
  // A later job must not re-enable the stopped job's continuation.
  c.openThread(other);
  c.send("Different request");
  brain.respond({ text: spawn });
  c.requests[1].respond({ text: "Independent reply" });
  c.advanceSubtasks();
  await flush();
  expect(c.requests.map(r => [r.method, r.path])).toEqual([
    ["POST", "/api/chat"], ["POST", "/api/chat"],
  ]);
  expect(brain.signal?.aborted).toBe(true);
  expect(c.savedCard().text).toBe("Jawaban dihentikan.");
  expect(c.savedCard(other).text).toBe("Independent reply");
});

test("composer Stop cancels its pending destructive confirmation", async () => {
  const c = client();
  c.send("Please delete this conversation");
  c.advanceSubtasks();
  c.requests[0].respond({ text: '~~~luma-action\n{"action":"delete_thread"}\n~~~' });
  await flush();
  expect(c.node("#modal").innerHTML).toContain("Jadwal hari ini");
  const confirm = c.node("#confirm-ok").onclick!;
  c.node("#stop-btn").onclick!();
  expect(c.node("#modal").innerHTML).toBe("");
  confirm(); // The dismissed dialog must not be able to commit.
  await flush();
  expect(c.thread(origin)).not.toBeNull();
  expect(c.savedCard().text).toBe("Jawaban dihentikan.");
});

test("terminal status before SSE done does not swallow result text or API files", async () => {
  const c = client();
  c.send("Check report");
  c.advanceSubtasks();
  c.requests[0].respond({ text: spawn });
  await flush();
  c.requests[1].respond({ agentId: "a1", status: "berjalan" });
  await flush();
  const stream = c.streams.get("/api/agent/a1/events")!;
  c.refreshLiveAgents();
  stream.emit({ type: "status", status: "selesai" });
  stream.emit({ type: "done", status: "selesai", result: "Agent's actual result" });
  expect(c.savedCard().text).toBe("Agent's actual result");
  c.requests[3].respond({ agentId: "a1", status: "selesai", endedAt: 1,
    result: "Agent's actual result", files: [{ name: "report.txt" }] });
  await flush();
  const expected = "Agent's actual result\n\nFile hasil: report.txt";
  expect(c.savedCard().text).toBe(expected);
  expect(c.node("#view").innerHTML).toContain(expected);
  // The older active snapshot must not regress the status or clear files.
  c.requests[2].respond({ agents: [{ agentId: "a1", status: "berjalan", files: [] }] });
  await flush();
  expect(c.savedCard().subtasks[0].status).toBe("selesai");
  expect(c.savedCard().text).toBe(expected);
});

test("poll result before spawn acknowledgement survives a replaced chat card", async () => {
  const c = client();
  c.send("Check report");
  c.advanceSubtasks();
  c.requests[0].respond({ text: spawn });
  await flush();
  const oldCard = c.card();
  const snapshot = structuredClone(c.state());
  snapshot.prefs.activeThreadId = other;
  c.replaceState(snapshot);
  expect(c.card()).not.toBe(oldCard);
  const otherCard = c.card(other).text;
  c.refreshLiveAgents();
  const completed = { agentId: "a1", status: "selesai", endedAt: 1, result: "Polled result" };
  c.requests[2].respond({ agents: [completed] });
  await flush();
  c.requests[1].respond({ agentId: "a1", status: "berjalan" });
  await flush();
  expect(c.savedCard().text).toBe("Polled result");
  expect(c.savedCard().subtasks[0]).toMatchObject({ agentId: "a1", status: "selesai" });
  expect(c.card(other).text).toBe(otherCard);
  c.openThread(origin);
  expect(c.node("#view").innerHTML).toContain("Polled result");

  // A later storage update can replace the card again with the same ID.
  // Reconcile it even when the next poll's agent signature is unchanged.
  snapshot.prefs.activeThreadId = origin;
  c.replaceState(snapshot);
  expect(c.node("#view").innerHTML).not.toContain("Polled result");
  c.refreshLiveAgents();
  c.requests[3].respond({ agents: [completed] });
  await flush();
  expect(c.node("#view").innerHTML).toContain("Polled result");
});

test("nested space delete stays bound when earlier ops rename another space to its name", async () => {
  const c = client();
  const action = c.executeWorkspaceAction({ action: "reorganize_workspace", params: {
    ops: [{ action: "reorganize_workspace", ops: [
      { action: "rename_space", spaceId: "sp-kerja", name: "Arsip" },
      { action: "rename_space", spaceId: "sp-pribadi", name: "Kerja" },
      { action: "delete_space", spaceName: "Kerja" },
    ] }],
  } });
  expect(c.node("#modal").innerHTML).toContain("Kerja");
  c.node("#confirm-ok").onclick!();
  expect((await action).ok).toBe(true);
  expect(c.state().spaces.map((s: { id: string }) => s.id)).not.toContain("sp-kerja");
  expect(c.state().spaces.find((s: { id: string }) => s.id === "sp-pribadi")?.name).toBe("Kerja");
});

test("nested group delete stays bound when earlier ops rename another group to its name", async () => {
  const c = client();
  const action = c.executeWorkspaceAction({ action: "reorganize_workspace", params: {
    ops: [{ action: "reorganize_workspace", ops: [
      { action: "rename_group", groupId: "gr-rencana", name: "Arsip" },
      { action: "rename_group", groupId: "gr-belanja", name: "Rencana" },
      { action: "delete_group", groupName: "Rencana" },
    ] }],
  } });
  expect(c.node("#modal").innerHTML).toContain("Rencana");
  c.node("#confirm-ok").onclick!();
  expect((await action).ok).toBe(true);
  expect(c.state().groups.map((g: { id: string }) => g.id)).not.toContain("gr-rencana");
  expect(c.state().groups.find((g: { id: string }) => g.id === "gr-belanja")?.name).toBe("Rencana");
});

test("nested space delete does not fall back when its bound space disappears", async () => {
  const c = client();
  const action = c.executeWorkspaceAction({ action: "reorganize_workspace", params: {
    ops: [{ action: "delete_space", spaceName: "Riset" }],
  } });
  const snapshot = structuredClone(c.state());
  snapshot.spaces = snapshot.spaces.filter((s: { id: string }) => s.id !== "sp-riset");
  snapshot.spaces.find((s: { id: string }) => s.id === "sp-kerja").name = "Riset";
  c.replaceState(snapshot);
  c.node("#confirm-ok").onclick!();
  expect((await action).ok).toBe(false);
  expect(c.state().spaces.find((s: { id: string }) => s.id === "sp-kerja")?.name).toBe("Riset");
});

test("nested group delete does not fall back when its bound group disappears", async () => {
  const c = client();
  const action = c.executeWorkspaceAction({ action: "reorganize_workspace", params: {
    ops: [{ action: "delete_group", groupName: "Rencana" }],
  } });
  const snapshot = structuredClone(c.state());
  snapshot.groups = snapshot.groups.filter((g: { id: string }) => g.id !== "gr-rencana");
  snapshot.groups.find((g: { id: string }) => g.id === "gr-belanja").name = "Rencana";
  c.replaceState(snapshot);
  c.node("#confirm-ok").onclick!();
  expect((await action).ok).toBe(false);
  expect(c.state().groups.find((g: { id: string }) => g.id === "gr-belanja")?.name).toBe("Rencana");
});
