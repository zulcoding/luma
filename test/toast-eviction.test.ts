import { describe, expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page";

/* Regression: eviction used animated _dismiss() (removal after 230ms)
   inside `while(children>=2)`, so a 3rd toast spun forever. Eviction
   must remove synchronously, preferring non-action toasts so an
   Urungkan toast survives. Extract toast() and run it behaviorally. */
function harness() {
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
  const toast = new Function("$", "document", "requestAnimationFrame",
    "setTimeout", "clearTimeout", src + "; return toast;")(
    () => stack, document, (f: any) => f(),
    fakeSetTimeout, fakeClearTimeout);
  const texts = () => stack.children.map((t: any) => t.children[0].textContent);
  return { toast, stack, texts, timers: () => timers };
}

const undo = { actionLabel: "Urungkan", duration: 8000, onAction: () => {} };

describe("toast eviction (P1 infinite loop)", () => {
  test("3rd toast returns, cap 2, oldest evicted synchronously", () => {
    const h = harness();
    h.toast("satu"); h.toast("dua");
    h.toast("tiga"); // hung forever before the fix
    expect(h.stack.children.length).toBe(2);
    expect(h.texts()).toEqual(["dua", "tiga"]);
    // Evicted toast's auto-dismiss timer cleared; no 230ms removal pending
    expect(h.timers().length).toBe(2);
    expect(h.timers().every((t: any) => t.ms !== 230)).toBe(true);
    h.toast("empat"); h.toast("lima");
    expect(h.texts()).toEqual(["empat", "lima"]);
  });

  test("undo toast preserved preferentially over plain toasts", () => {
    const h = harness();
    h.toast("aksi", undo); h.toast("biasa");
    h.toast("baru"); // evicts "biasa", not the older undo toast
    expect(h.texts()).toEqual(["aksi", "baru"]);
    h.toast("lagi"); // still preserves undo
    expect(h.texts()).toEqual(["aksi", "lagi"]);
  });

  test("both undo: oldest evicted, cap still 2, no hang", () => {
    const h = harness();
    h.toast("undo1", undo); h.toast("undo2", undo);
    h.toast("baru");
    expect(h.texts()).toEqual(["undo2", "baru"]);
    expect(h.timers().length).toBe(2);
  });
});
