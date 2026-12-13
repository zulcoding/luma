import { describe, expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page";
import { ACTION_CORE_JS } from "../src/action-core.ts";

const core = new Function(
  ACTION_CORE_JS + ";return {lumaActExecute,lumaActEnsureRevs};",
)() as any;
const lumaActExecute = core.lumaActExecute;

function freshState(): any {
  return core.lumaActEnsureRevs({
    spaces: [{ id: "sp1", name: "Pribadi" }],
    groups: [],
    threads: [],
    tasks: [{ id: "tk1", title: "Proposal tugas", steps: [] }],
    studio: {
      docs: [{ id: "doc1", title: "Proposal dokumen" }],
      decks: [{ id: "deck1", title: "Proposal deck" }],
      visuals: [{ id: "vis1", title: "Proposal visual" }],
    },
    prefs: {},
  });
}

describe("RZ-Reviewer 86 P2 fixes", () => {
  test("studio search hits preserve type (doc/slides/visual)", () => {
    const out: any = lumaActExecute(freshState(), {
      action: "search_workspace", actor: "user", requestId: "r1",
      params: { query: "proposal" },
    }, { now: 1_700_000_000_000, uid: (p: string) => p + "-x" });
    const byId = Object.fromEntries(
      out.result.data.hits.map((h: any) => [h.id, h]));
    expect(byId.doc1.mode).toBe("doc");
    expect(byId.deck1.mode).toBe("slides");
    expect(byId.vis1.mode).toBe("visual");
    expect(byId.tk1.kind).toBe("task");
  });

  test("client opens studio hit with its mode, task hit selects task", () => {
    expect(APP_PAGE_HTML).toContain('hit.mode?":"+esc(hit.mode)');
    expect(APP_PAGE_HTML).toContain("openStudio(mode,p[1])");
    expect(APP_PAGE_HTML).not.toContain('openStudio("doc",p[1])');
    expect(APP_PAGE_HTML).toContain(
      'selectedTaskId=p[1];selectedStepId=null;');
    expect(APP_PAGE_HTML).toContain('taskFilter="semua";setView("tugas")');
  });

  test("toast pause/resume: single state, no duplicate timers", () => {
    // Extract toast() from served HTML and run with fake DOM + timers.
    const start = APP_PAGE_HTML.indexOf("function toast(msg,opts){");
    const end = APP_PAGE_HTML.indexOf("function trackComposerHeight()");
    const src = APP_PAGE_HTML.slice(start, end);
    let timers: any[] = [];
    let nextId = 1;
    const fakeSetTimeout = (fn: any, ms: number) => {
      const id = nextId++; timers.push({ id, fn, ms }); return id;
    };
    const fakeClearTimeout = (id: any) => {
      timers = timers.filter((t) => t.id !== id);
    };
    const makeEl = (): any => ({
      children: [] as any[], className: "", textContent: "",
      classList: { add() {}, remove() {} },
      listeners: {} as Record<string, any>,
      appendChild(c: any) { this.children.push(c); c.parent = this; },
      addEventListener(n: string, f: any) { this.listeners[n] = f; },
      remove() {
        if (this.parent) this.parent.children =
          this.parent.children.filter((c: any) => c !== this);
      },
      get firstChild() { return this.children[0]; },
    });
    const stack = makeEl();
    const document = {
      querySelector: () => stack,
      createElement: () => makeEl(),
    };
    const $ = (s: string) => document.querySelector();
    const run = new Function("$", "document", "requestAnimationFrame",
      "setTimeout", "clearTimeout",
      src + "; return toast;");
    const toast = run($, document, (f: any) => f(),
      fakeSetTimeout, fakeClearTimeout);
    let undone = 0;
    toast("Halo", { actionLabel: "Urungkan", duration: 8000,
      onAction: () => undone++ });
    const t = stack.children[0];
    expect(timers.length).toBe(1); // armed once
    t.listeners.mouseenter();       // pause
    expect(timers.length).toBe(0);
    t.listeners.focusin();          // already paused: no-op
    expect(timers.length).toBe(0);
    t.listeners.mouseleave();       // still focused: stays paused
    expect(timers.length).toBe(0);
    t.listeners.focusout();         // resume: exactly one timer
    expect(timers.length).toBe(1);
    t.listeners.mouseenter();
    t.listeners.mouseleave();
    t.listeners.mouseleave();       // stray leave: no duplicate arm
    expect(timers.length).toBe(1);
    // Undo click clears timer and fires once
    const btn = t.children[1];
    btn.onclick();
    expect(undone).toBe(1);
    // dismiss scheduled removal timer only; auto-dismiss timer cleared
    expect(timers.length).toBe(1);
    expect(timers[0].ms).toBe(230);
    t._dismiss();                   // idempotent
    expect(timers.length).toBe(1);
  });
});
