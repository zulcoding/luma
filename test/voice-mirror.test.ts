/**
 * Voice turns mirror into chat realtime + create-vs-reply guidance +
 * created-thread visibility + mobile sidebar drawer.
 */
import { expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page.ts";
import { TurnIdAssigner } from "../src/contract.ts";
import {
  LUMA_LIVE_TOOLS,
  TOOL_SYSTEM_INSTRUCTION,
} from "../src/gemini-upstream.ts";

test("live voice turns mirror into call thread chat", () => {
  expect(APP_PAGE_HTML).toContain("mirrorCallTurn(speaker,text,final,turnId)");
  expect(APP_PAGE_HTML).toContain("provisional:true");
  expect(APP_PAGE_HTML).toContain("Suara · sementara");
  expect(APP_PAGE_HTML).toContain("clearMirrorProvisional()");
  // provisional bubbles never persisted
  expect(APP_PAGE_HTML).toContain("return !m.provisional");
  // voice action handler exists (regression: parallel build dropped it)
  expect(APP_PAGE_HTML).toContain("function handleVoiceAction(ws,act)");
});

test("reply in current chat is default, create only when explicit", () => {
  expect(TOOL_SYSTEM_INSTRUCTION).toContain("reply me in chat");
  expect(TOOL_SYSTEM_INSTRUCTION).toContain("JANGAN pernah membuat thread baru");
  const names = LUMA_LIVE_TOOLS[0].functionDeclarations.map((d) => d.name);
  expect(names).toContain("reply_thread");
  const create = LUMA_LIVE_TOOLS[0].functionDeclarations.find(
    (d) => d.name === "create_thread",
  );
  expect(create?.description).toContain("eksplisit");
});

test("created thread visible: search cleared, group uncollapsed, opened", () => {
  expect(APP_PAGE_HTML).toContain('act.action==="create_thread"');
  expect(APP_PAGE_HTML).toContain('searchQuery="";');
  expect(APP_PAGE_HTML).toContain('collapsedGroups["__none"]=false');
});

test("mobile topbar hamburger + scrim outside-click + Esc close", () => {
  expect(APP_PAGE_HTML).toContain('id="sidebar-scrim"');
  expect(APP_PAGE_HTML).toContain('aria-label="Buka menu"');
  expect(APP_PAGE_HTML).toContain("#brand-center{display:none}");
  expect(APP_PAGE_HTML).toContain('$("#sidebar-scrim").onclick');
  expect(APP_PAGE_HTML).toContain('e.key==="Escape"');
  expect(APP_PAGE_HTML).toContain("aria-expanded");
});

test("turn identity: replay deduped, repeated same-text utterance kept", () => {
  const ids = new TurnIdAssigner();
  // Client mirror rule (app-page mirrorSeenFinals): a final mirrors
  // unless its turnId was already finalized.
  const seen = new Set<string>();
  const mirrored: string[] = [];
  const final = (speaker: "Anda" | "Luma", text: string, turnId: string) => {
    if (seen.has(turnId)) return;
    seen.add(turnId);
    mirrored.push(`${speaker}:${text}`);
  };

  // Interim updates and the closing final share one identity.
  const open = ids.assign("Anda", false);
  expect(ids.assign("Anda", false)).toBe(open);
  expect(ids.assign("Anda", true)).toBe(open);
  final("Anda", "iya", open);
  // Replay of the same final event: same id, deduped.
  final("Anda", "iya", open);
  // A separate final-only "iya" is a new utterance: fresh id, kept.
  const second = ids.assign("Anda", true);
  expect(second).not.toBe(open);
  final("Anda", "iya", second);
  // Speakers have independent open turns.
  const lumaOpen = ids.assign("Luma", false);
  const andaOpen = ids.assign("Anda", false);
  expect(lumaOpen).not.toBe(andaOpen);
  expect(ids.assign("Luma", true)).toBe(lumaOpen);
  expect(ids.assign("Anda", true)).toBe(andaOpen);

  expect(mirrored).toEqual(["Anda:iya", "Anda:iya"]);
  // No text-based dedupe left in the client.
  expect(APP_PAGE_HTML).not.toContain("mirrorLastFinal");
  expect(APP_PAGE_HTML).toContain("mirrorSeenFinals[turnId]");
});
