import { describe, expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page.ts";

// Muse-style compact floating call icon (Rizky screenshot reference):
// avatar circle + name/status pill + vertical rail (end/mute/expand),
// end call directly without expanding, default on call start.
describe("Muse-style floating call icon", () => {
  test("cluster markup: avatar, pill, rail with ID aria labels", () => {
    expect(APP_PAGE_HTML).toContain('id="orb" role="group" aria-label="Panggilan Luma melayang"');
    expect(APP_PAGE_HTML).toContain("id=\"orb-avatar\" aria-hidden=\"true\" tabindex=\"-1\"");
    // One combined pill: avatar + timer badge + rail, no separate pill.
    expect(APP_PAGE_HTML).not.toContain('id="orb-pill"');
    expect(APP_PAGE_HTML).not.toContain('id="orb-main"');
    expect(APP_PAGE_HTML).not.toContain('id="orb-rail"');
    expect(APP_PAGE_HTML).toContain('<span id="orb-status">00:00</span>');
    expect(APP_PAGE_HTML).toContain('class="orb-sep"');
    expect(APP_PAGE_HTML).toContain('class="orb-btn end" id="orb-end" aria-label="Akhiri panggilan"');
    expect(APP_PAGE_HTML).toContain('id="orb-mute" aria-label="Bisukan mikrofon" aria-pressed="false"');
    expect(APP_PAGE_HTML).toContain('id="orb-expand" aria-label="Perbesar panggilan"');
  });

  test("default start is icon; expand/minimize round-trip", () => {
    expect(APP_PAGE_HTML).toContain('call.active=true;call.view="orb"');
    expect(APP_PAGE_HTML).toContain('$("#orb-expand").onclick=function(){setCallView("float");}');
    // Panel minimize returns to the icon.
    expect(APP_PAGE_HTML).toContain('$("#call-min").onclick=function(){setCallView("orb");}');
    // Tapping avatar/pill (no drag) expands.
    expect(APP_PAGE_HTML).toContain('else if(drag.onAvatar)setCallView("float"); /* tap avatar expands */');
  });

  test("end call + mute act directly from icon, no expand needed", () => {
    expect(APP_PAGE_HTML).toContain('$("#orb-end").onclick=function(){endCall();}');
    expect(APP_PAGE_HTML).toContain('$("#orb-mute").onclick=function(){toggleMute();}');
    // Rail presses must not start a drag or expand.
    expect(APP_PAGE_HTML).toContain('$(sel).addEventListener("pointerdown",function(e){e.stopPropagation();})');
    // Shared mute keeps panel + icon in sync, mic-off icon + pressed state.
    expect(APP_PAGE_HTML).toContain("micOff:ic(");
    expect(APP_PAGE_HTML).toContain('mute.setAttribute("aria-pressed",call.muted?"true":"false")');
  });

  test("status pill: listening/speaking/muted/connecting + timer", () => {
    expect(APP_PAGE_HTML).toContain('return "Mendengarkan";');
    expect(APP_PAGE_HTML).toContain('return "Luma bicara";');
    expect(APP_PAGE_HTML).toContain('return "Mikrofon bisu";');
    expect(APP_PAGE_HTML).toContain('$("#orb-status").textContent=fmtClock(callElapsed());');
    expect(APP_PAGE_HTML).toContain('orb.setAttribute("aria-label",label)');
    expect(APP_PAGE_HTML).toContain("id=\"orb-avatar\" aria-hidden=\"true\" tabindex=\"-1\"");
  });

  test("draggable with persisted, clamped position; red end only", () => {
    expect(APP_PAGE_HTML).toContain('var ORB_KEY="luma_call_orb_v1";');
    expect(APP_PAGE_HTML).toContain("localStorage.setItem(ORB_KEY");
    expect(APP_PAGE_HTML).toContain("function clampOrb()");
    expect(APP_PAGE_HTML).toContain(".orb-btn.end{color:var(--danger)}");
    expect(APP_PAGE_HTML).not.toContain('id="orb-timer"');
  });
});
