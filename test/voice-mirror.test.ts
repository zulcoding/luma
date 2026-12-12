/**
 * Voice turns mirror into chat realtime + create-vs-reply guidance +
 * created-thread visibility + mobile sidebar drawer.
 */
import { expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page.ts";
import {
  LUMA_LIVE_TOOLS,
  TOOL_SYSTEM_INSTRUCTION,
} from "../src/gemini-upstream.ts";

test("live voice turns mirror into call thread chat", () => {
  expect(APP_PAGE_HTML).toContain("mirrorCallTurn(speaker,text,final)");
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
