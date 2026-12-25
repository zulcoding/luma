import { describe, expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page.ts";

/**
 * Deterministic screen-reader *semantics* regression (zero-dep, CI-gated).
 *
 * This asserts the ARIA contract a screen reader consumes — landmark
 * names/uniqueness, reference resolution, disclosure/current state,
 * live regions, dialog naming + focus trap, DOM (focus) order — from
 * the shipped markup and by executing openModal against a fake DOM.
 * It is NOT a real screen-reader pass: NVDA/VoiceOver behaviour remains
 * UNVERIFIED until a human/AT run says otherwise.
 */

const staticHtml = APP_PAGE_HTML.split("<script>")[0];

interface Tag {
  name: string;
  open: string;
  attrs: Record<string, string>;
}

function tags(): Tag[] {
  return [...staticHtml.matchAll(/<([a-z][a-z0-9-]*)\b([^>]*)>/g)].map((m) => {
    const attrs: Record<string, string> = {};
    for (const a of m[2].matchAll(/([a-z-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    return { name: m[1], open: m[0], attrs };
  });
}

const all = tags();
const byId = new Map(all.filter((t) => t.attrs.id).map((t) => [t.attrs.id, t]));

describe("sr semantics: landmarks and references", () => {
  test("exactly one main; every nav/aside landmark is named and unique per type", () => {
    expect(all.filter((t) => t.name === "main")).toHaveLength(1);
    for (const landmark of ["nav", "aside"]) {
      const labels = all
        .filter((t) => t.name === landmark)
        .map((t) => (t.attrs["aria-label"] ?? "").trim());
      expect(labels.length).toBeGreaterThan(0);
      expect(labels).not.toContain("");
      expect(new Set(labels).size).toBe(labels.length);
    }
    expect(byId.get("sidebar")?.attrs["aria-label"]).toBe("Sidebar percakapan");
    expect(byId.get("bottom-nav")?.attrs["aria-label"]).toBe("Navigasi utama");
    expect(byId.get("studio")?.attrs["aria-label"]).toBe("Studio");
  });

  test("no duplicate ids; every aria reference resolves to a static id", () => {
    const ids = all.map((t) => t.attrs.id).filter(Boolean);
    expect(new Set(ids).size).toBe(ids.length);
    for (const t of all) {
      for (const ref of ["aria-labelledby", "aria-describedby", "aria-controls"]) {
        for (const id of (t.attrs[ref] ?? "").split(/\s+/).filter(Boolean))
          expect(byId.has(id)).toBe(true);
      }
    }
  });

  test("no prohibited naming and no unfocusable fake buttons", () => {
    // aria-label on a plain div/span (no role) is ignored by AT
    // (axe aria-prohibited-attr); a role=button that cannot take
    // keyboard focus promises an action SR/keyboard users cannot reach.
    for (const t of all) {
      if ((t.name === "div" || t.name === "span") && t.attrs["aria-label"])
        expect(t.attrs.role).toBeDefined();
      if (t.attrs.role === "button" && t.name !== "button")
        expect(Number(t.attrs.tabindex ?? "-1")).toBeGreaterThanOrEqual(0);
    }
    // Pointer-only drag/resize affordances stay out of the a11y tree;
    // their text/equivalent controls remain reachable.
    expect(byId.get("call-head")?.attrs["aria-label"]).toBeUndefined();
    expect(byId.get("call-resize")?.attrs["aria-hidden"]).toBe("true");
    expect(byId.get("call-resize")?.attrs.role).toBeUndefined();
    expect(byId.get("wave")?.attrs["aria-hidden"]).toBe("true");
  });

  test("decorative icon svg is hidden from AT", () => {
    expect(APP_PAGE_HTML).toContain('stroke-linejoin="round" aria-hidden="true">');
  });
});

describe("sr semantics: state, live regions, focus order", () => {
  test("disclosure controls start collapsed, control a real region, and stay in sync", () => {
    for (const [id, controls] of [
      ["hamburger", "sidebar"],
      ["plus-btn", "plus-menu"],
    ] as const) {
      expect(byId.get(id)?.attrs["aria-expanded"]).toBe("false");
      expect(byId.get(id)?.attrs["aria-controls"]).toBe(controls);
    }
    // Every code path that opens/closes these regions updates the state.
    expect(APP_PAGE_HTML).toContain(
      'hb.setAttribute("aria-expanded",open?"true":"false")',
    );
    expect(APP_PAGE_HTML).toContain(
      'this.setAttribute("aria-expanded",menu.classList.contains("open")?"true":"false")',
    );
    expect(
      APP_PAGE_HTML.match(/\$\("#plus-btn"\)\.setAttribute\("aria-expanded","false"\)/g),
    ).toHaveLength(2); // menu-item click + outside click
  });

  test("current-item state is exposed, not colour/class only", () => {
    expect(APP_PAGE_HTML).toContain(
      `state.prefs.view===it[0]?" aria-current='page'":""`,
    );
    expect(APP_PAGE_HTML).toContain(
      `i===studioState.slideIdx?" aria-current='true'":""`,
    );
    expect(byId.get("orb-mute")?.attrs["aria-pressed"]).toBe("false");
    expect(APP_PAGE_HTML).toContain(
      'mute.setAttribute("aria-pressed",call.muted?"true":"false")',
    );
  });

  test("status changes are live; the per-second timer is not", () => {
    expect(byId.get("toast-stack")?.attrs["aria-live"]).toBe("polite");
    expect(byId.get("call-status")?.attrs["aria-live"]).toBe("polite");
    expect(byId.get("login-err")?.attrs.role).toBe("alert");
    expect(byId.get("call-timer")?.attrs["aria-live"]).toBeUndefined();
    expect(byId.get("orb-status")?.attrs["aria-live"]).toBeUndefined();
  });

  test("DOM order is the focus/reading order: sidebar, topbar, main, composer, nav, overlays, login", () => {
    const order = [
      "sidebar",
      "hamburger",
      "sidebar-toggle",
      "panggil-btn",
      "view",
      "edit-cancel",
      "plus-btn",
      "composer-input",
      "mic-btn",
      "stop-btn",
      "send-btn",
      "bottom-nav",
      "studio",
      "call-overlay",
      "orb",
      "modal",
      "toast-stack",
      "login-gate",
    ];
    const positions = order.map((id) => staticHtml.indexOf(`id="${id}"`));
    expect(positions).not.toContain(-1);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  test("prompt modal input is labelled by association, not proximity", () => {
    expect(APP_PAGE_HTML).toContain("<label for='modal-input'");
    expect(APP_PAGE_HTML).toContain("<input id='modal-input'");
  });
});

describe("sr semantics: modal dialog", () => {
  test("static dialog semantics", () => {
    const modal = byId.get("modal");
    expect(modal?.attrs.role).toBe("dialog");
    expect(modal?.attrs["aria-modal"]).toBe("true");
    expect(modal?.attrs.tabindex).toBe("-1");
  });

  function fakeModal(withInput: boolean) {
    const doc: { activeElement: unknown; body: object } = {
      activeElement: null,
      body: {},
    };
    const mkBtn = (name: string, extra: object = {}) => ({
      name,
      disabled: false,
      tabIndex: 0,
      isConnected: true,
      focus() {
        doc.activeElement = this;
      },
      ...extra,
    });
    const caller = mkBtn("caller");
    const composer = mkBtn("composer");
    const first = mkBtn("first");
    const hiddenBtn = mkBtn("hidden", { hidden: true });
    const ariaHiddenBtn = mkBtn("aria-hidden", {
      getAttribute: (k: string) => (k === "aria-hidden" ? "true" : null),
    });
    const zeroBtn = mkBtn("zero-size", { offsetWidth: 0, offsetHeight: 0 });
    const last = mkBtn("last");
    const heading: { id?: string } = {};
    const input = { ...mkBtn("input"), select() {} };
    const attrs: Record<string, string> = {};
    const modal: Record<string, unknown> = {
      innerHTML: "",
      tabIndex: -1,
      onkeydown: null,
      contains: () => false,
      querySelector: (sel: string) => (sel === "h3" ? heading : null),
      querySelectorAll: (sel: string) =>
        sel === "input,select"
          ? withInput
            ? [input]
            : []
          : [first, hiddenBtn, ariaHiddenBtn, zeroBtn, last],
      setAttribute: (k: string, v: string) => (attrs[k] = v),
      removeAttribute: (k: string) => delete attrs[k],
      focus() {
        doc.activeElement = modal;
      },
    };
    const backClasses = new Set<string>();
    const back = {
      classList: {
        add: (c: string) => backClasses.add(c),
        remove: (c: string) => backClasses.delete(c),
        contains: (c: string) => backClasses.has(c),
      },
      addEventListener() {},
    };
    const a = APP_PAGE_HTML.indexOf("var modalReturnFocus");
    const b = APP_PAGE_HTML.indexOf("function promptModal", a);
    const api = new Function(
      "$",
      "document",
      APP_PAGE_HTML.slice(a, b) +
        "; return {openModal:openModal,closeModal:closeModal,dismissModal:dismissModal};",
    )(
      (sel: string) =>
        sel === "#modal" ? modal : sel === "#composer-input" ? composer : back,
      doc,
    );
    return {
      ...api,
      modal,
      heading,
      attrs,
      doc,
      caller,
      composer,
      first,
      hiddenBtn,
      last,
      input,
      backClasses,
    };
  }

  test("dialog is named by its heading and receives focus when it has no input", async () => {
    const f = fakeModal(false);
    f.openModal("<h3>Hapus?</h3><button>Batal</button>");
    expect(f.heading.id).toBe("modal-title");
    expect(f.attrs["aria-labelledby"]).toBe("modal-title");
    await new Promise((r) => setTimeout(r, 50));
    expect(f.doc.activeElement).toBe(f.modal);
  });

  test("prompt dialog focuses its input instead of the container", async () => {
    const f = fakeModal(true);
    f.openModal("<h3>Nama</h3><input id='modal-input'>");
    await new Promise((r) => setTimeout(r, 50));
    expect(f.doc.activeElement).toBe(f.input);
  });

  test("Tab trap wraps at both ends (aria-modal is truthful)", () => {
    const f = fakeModal(false);
    f.openModal("<h3>Hapus?</h3>");
    const key = f.modal.onkeydown as (e: object) => void;
    let prevented = 0;
    const ev = (shiftKey: boolean) => ({
      key: "Tab",
      shiftKey,
      preventDefault: () => prevented++,
    });
    f.doc.activeElement = f.last;
    key(ev(false));
    expect(f.doc.activeElement).toBe(f.first);
    f.doc.activeElement = f.first;
    key(ev(true));
    expect(f.doc.activeElement).toBe(f.last);
    f.doc.activeElement = f.modal;
    key(ev(true));
    expect(f.doc.activeElement).toBe(f.last);
    expect(prevented).toBe(3);
    // Non-Tab/Escape keys are untouched.
    key({ key: "Enter", shiftKey: false, preventDefault: () => prevented++ });
    expect(prevented).toBe(3);
  });

  test("Tab trap skips hidden, aria-hidden and zero-size controls", () => {
    const f = fakeModal(false);
    f.openModal("<h3>Hapus?</h3>");
    const key = f.modal.onkeydown as (e: object) => void;
    const ev = (shiftKey: boolean) => ({
      key: "Tab",
      shiftKey,
      preventDefault() {},
    });
    // last visible wraps to first visible, never to a hidden control.
    f.doc.activeElement = f.last;
    key(ev(false));
    expect(f.doc.activeElement).toBe(f.first);
    f.doc.activeElement = f.first;
    key(ev(true));
    expect(f.doc.activeElement).toBe(f.last);
    // Focus stranded on a hidden control is pulled back into the trap.
    f.doc.activeElement = f.hiddenBtn;
    key(ev(false));
    expect(f.doc.activeElement).toBe(f.first);
  });

  test("closeModal restores focus to the caller; reopening keeps the original caller", () => {
    const f = fakeModal(false);
    f.doc.activeElement = f.caller;
    f.openModal("<h3>Hapus?</h3>");
    f.doc.activeElement = f.first;
    // Replacing modal content while open must not capture an in-modal
    // control as the return target.
    f.openModal("<h3>Lain?</h3>");
    f.closeModal();
    expect(f.doc.activeElement).toBe(f.caller);
    expect(f.backClasses.has("open")).toBe(false);
    // Idempotent: a stray Escape/close after close steals no focus.
    f.doc.activeElement = f.first;
    f.closeModal();
    expect(f.doc.activeElement).toBe(f.first);
  });

  test("closeModal falls back to the composer when the caller is gone", () => {
    const f = fakeModal(false);
    f.caller.isConnected = false;
    f.doc.activeElement = f.caller;
    f.openModal("<h3>Hapus?</h3>");
    f.closeModal();
    expect(f.doc.activeElement).toBe(f.composer);
  });

  test("Escape dismisses via onDismiss (confirm queue resolves, not just closes)", () => {
    const f = fakeModal(false);
    let dismissed = 0;
    f.doc.activeElement = f.caller;
    f.openModal("<h3>Konfirmasi?</h3>", () => {
      dismissed++;
      f.closeModal();
    });
    const key = f.modal.onkeydown as (e: object) => void;
    let prevented = 0;
    let stopped = 0;
    key({
      key: "Escape",
      preventDefault: () => prevented++,
      stopPropagation: () => stopped++,
    });
    expect(dismissed).toBe(1);
    expect(prevented).toBe(1);
    expect(stopped).toBe(1);
    expect(f.doc.activeElement).toBe(f.caller);
    // Second Escape is a no-op, not a double resolve.
    f.dismissModal();
    expect(dismissed).toBe(1);
  });

  test("Escape without onDismiss simply closes and restores focus", () => {
    const f = fakeModal(false);
    f.doc.activeElement = f.caller;
    f.openModal("<h3>Hapus?</h3>");
    (f.modal.onkeydown as (e: object) => void)({
      key: "Escape",
      preventDefault() {},
      stopPropagation() {},
    });
    expect(f.backClasses.has("open")).toBe(false);
    expect(f.doc.activeElement).toBe(f.caller);
  });
});
