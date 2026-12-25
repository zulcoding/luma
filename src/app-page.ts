/**
 * Full Luma web UI (standalone client), served at GET / by the relay.
 *
 * One self-contained HTML document: inline CSS + JS, no build step,
 * no external assets except Google Fonts (system fallbacks). This is
 * the public web version of the approved Luma Space prototype for
 * https://luma.halotec.my.id — same origin as the relay, so the call
 * system connects to wss://<same host>/ws and the Origin allowlist
 * entry is simply this host.
 *
 * Chat/workspace state persists in localStorage key luma_state_v1.
 * The text agent is simulated demo data; voice is real via the relay
 * (Gemini Live upstream) with automatic fallback to simulated
 * transcription when the mic or relay is unavailable. No API key or
 * credential of any kind exists in this file.
 *
 * Step 3: the pure luma-action executor (src/action-core.ts) is
 * embedded verbatim into the client script; this file owns the
 * confirm card (destructive), undo toast (non-destructive),
 * persistence and rendering around it.
 */

import { ACTION_CORE_JS } from "./action-core.ts";

export const APP_PAGE_HTML = `<!doctype html>
<html lang="id" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Luma</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@500;600;700&family=DM+Sans:opsz,wght@9..40,400;9..40,500;9..40,700&family=JetBrains+Mono:wght@400;600&display=swap" rel="stylesheet">
<style>
:root{
  --bg:#212121;--sidebar:#171717;--panel:#262626;--panel2:#2a2a2a;--bubble:#2f2f2f;
  --text:#f5f5f5;--muted:#a3a3a3;--border:#3a3a3a;--accent:#f5f5f5;--on-accent:#171717;
  --hover:#2f2f2f;--mark:#525252;--danger:#f04438;--danger-text:#f97066;--shadow:0 12px 40px rgba(0,0,0,.5);
  --icon:#d4d4d4;--icon-bg:#2f2f2f;
}
html[data-theme="light"]{
  --bg:#ffffff;--sidebar:#f9f9f9;--panel:#f4f4f4;--panel2:#ececec;--bubble:#f4f4f4;
  --text:#171717;--muted:#6b6b6b;--border:#e3e3e3;--accent:#171717;--on-accent:#ffffff;
  --hover:#ececec;--mark:#d4d4d4;--danger-text:#b42318;--shadow:0 12px 40px rgba(0,0,0,.16);
  --icon:#404040;--icon-bg:#ececec;
}
*{box-sizing:border-box;margin:0;padding:0}
svg{width:18px;height:18px;flex:none}
html,body{height:100%}
body{font-family:"DM Sans",system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--text);overflow:hidden}
h1,h2,h3,.display{font-family:"Plus Jakarta Sans","DM Sans",system-ui,sans-serif}
.mono{font-family:"JetBrains Mono",ui-monospace,monospace}
button{font:inherit;color:inherit;background:none;border:none;cursor:pointer}
input,textarea,select{font:inherit;color:var(--text);background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:8px 10px;outline:none}
input:focus,textarea:focus,select:focus{border-color:var(--muted)}
::-webkit-scrollbar{width:6px;height:6px}
::-webkit-scrollbar-thumb{background:var(--border);border-radius:3px}
mark{background:var(--mark);color:var(--text);border-radius:2px;padding:0 1px}
#app{display:flex;height:100dvh;width:100%}
body.auth-pending #app,body.auth-pending #studio,body.auth-pending #orb,body.auth-pending #call-overlay{visibility:hidden}
/* ---------- sidebar ---------- */
#sidebar{background:var(--sidebar);border-right:1px solid var(--border);display:flex;flex-direction:column;flex:none;width:268px;transition:width .18s ease;overflow:hidden;z-index:60}
#sidebar.mini{width:56px}
#sidebar.hidden{display:none}
#sidebar .sb-head{display:flex;align-items:center;gap:8px;padding:12px}
.logo{width:30px;height:30px;border-radius:9px;background:var(--accent);color:var(--on-accent);display:flex;align-items:center;justify-content:center;font-weight:700;font-family:"Plus Jakarta Sans",sans-serif;flex:none}
.sb-scroll{flex:1;overflow-y:auto;padding:0 10px 14px}
.sb-section{margin-top:16px}
.sb-label{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);padding:0 8px 6px;display:flex;justify-content:space-between;align-items:center}
.sb-label button{color:var(--muted);font-size:15px;line-height:1;padding:2px 6px;border-radius:6px}
.sb-label button:hover{background:var(--hover);color:var(--text)}
.sb-item{display:flex;align-items:center;gap:8px;width:100%;text-align:left;padding:7px 8px;border-radius:9px;font-size:14px;position:relative}
.sb-item:hover{background:var(--hover)}
.sb-item.active{background:var(--panel2);font-weight:600}
.sb-item .grow{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sb-item .count{font-size:11px;color:var(--muted)}
.sb-main{display:flex;align-items:center;gap:8px;flex:1;min-width:0;text-align:left;padding:0}
.thread-main{display:flex;align-items:center;gap:9px;flex:1;min-width:0;text-align:left;padding:0}
.row-actions{display:none;gap:2px;flex:none}
.sb-item:hover .row-actions,.sb-item:focus-within .row-actions,.thread-row:hover .row-actions,.thread-row:focus-within .row-actions{display:flex}
@media (hover:none){.row-actions{display:flex}}
.icon-btn{width:30px;height:30px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;color:var(--muted);flex:none}
.icon-btn:hover{background:var(--hover);color:var(--text)}
.icon-btn:focus-visible{outline:2px solid var(--muted);outline-offset:1px}
.icon-btn svg{width:16px;height:16px}
/* Thread/space/group row actions: higher contrast + 30px hit target
   (Gemini visual note); title truncates via .grow min-width:0, so
   the wider action strip never breaks the row width. */
.row-actions .icon-btn{color:var(--icon);background:var(--icon-bg)}
.row-actions .icon-btn:hover{color:var(--text);background:var(--hover)}
.row-actions .icon-btn svg{width:19px;height:19px;stroke-width:2.4}
#sidebar.mini .sb-scroll,#sidebar.mini .sb-title{display:none}
.search-box{display:flex;align-items:center;gap:7px;background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:7px 10px;margin:2px 2px 4px}
.search-box svg{width:15px;height:15px;color:var(--muted);flex:none}
.search-box input{flex:1;background:none;border:none;padding:0;font-size:14px;min-width:0}
.snippet{font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 8px 6px 34px}
/* ---------- main ---------- */
#main{flex:1;display:flex;flex-direction:column;min-width:0}
#topbar{height:56px;flex:none;display:flex;align-items:center;gap:8px;padding:0 14px;border-bottom:1px solid var(--border);position:relative}
#breadcrumb{font-size:14px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
#breadcrumb b{color:var(--text);font-weight:600}
#brand-center{position:absolute;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:8px;font-weight:700;font-family:"Plus Jakarta Sans",sans-serif}
#brand-center .logo{width:28px;height:28px;border-radius:50%}
#panggil-btn{display:flex;align-items:center;gap:7px;background:var(--accent);color:var(--on-accent);border-radius:999px;padding:8px 16px;font-weight:600;font-size:14px;flex:none}
#panggil-btn svg{width:15px;height:15px}
#panggil-btn .dot{width:8px;height:8px;border-radius:50%;background:var(--on-accent);display:none}
/* call active: orb/panel rail owns call controls, hide topbar Panggil (no double) */
#panggil-btn.live{display:none}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.3}}
#hamburger{display:none}
#view{flex:1;overflow-y:auto;min-height:0}
.column{max-width:740px;margin:0 auto;padding:20px 16px calc(28px + var(--composer-height,96px));width:100%}
/* ---------- chat ---------- */
.empty-hero{text-align:center;padding:48px 0 26px}
.empty-hero .logo{width:56px;height:56px;border-radius:18px;font-size:26px;margin:0 auto 14px}
.empty-hero h1{font-size:26px;margin-bottom:6px}
.empty-hero p{color:var(--muted);font-size:15px}
.starter-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:8px}
.starter{border:1px solid var(--border);background:var(--panel);border-radius:16px;padding:14px;text-align:left}
.starter:hover{background:var(--panel2)}
.starter .cat{font-size:11px;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);margin-bottom:4px}
.starter .txt{font-size:14.5px;font-weight:500}
.msg{margin:18px 0;display:flex;flex-direction:column}
.msg.user{align-items:flex-end}
.msg .bubble{background:var(--bubble);border-radius:22px;padding:10px 16px;max-width:85%;white-space:pre-wrap;word-break:break-word;font-size:15.5px;line-height:1.5}
.msg.luma .body{font-size:15.5px;line-height:1.6;white-space:pre-wrap;word-break:break-word}
.msg-actions{display:flex;gap:2px;margin-top:5px;opacity:0;transition:opacity .15s}
.msg:hover .msg-actions{opacity:1}
@media (hover:none){.msg-actions{opacity:1}}
.msg-actions button{font-size:12px;color:var(--muted);padding:4px 8px;border-radius:7px;display:inline-flex;gap:4px;align-items:center}
.msg-actions button:hover{background:var(--hover);color:var(--text)}
.msg-actions svg{width:13px;height:13px}
.subtasks{border:1px solid var(--border);border-radius:14px;background:var(--panel);padding:8px;margin:10px 0}
.subtask{border-radius:10px;padding:7px 9px}
.subtask:hover{background:var(--hover)}
.subtask-head{display:flex;align-items:center;gap:9px;width:100%;text-align:left;font-size:14px}
.subtask-head>svg,.tc-head>svg,.studio-card>svg{width:16px;height:16px;flex:none;color:var(--muted)}
.st-ic{width:18px;height:18px;flex:none;display:flex;align-items:center;justify-content:center}
.st-ic svg{width:16px;height:16px}
.spin{animation:rot 1s linear infinite}
@keyframes rot{to{transform:rotate(360deg)}}
.st-label{font-size:11.5px;color:var(--muted);border:1px solid var(--border);border-radius:999px;padding:1px 8px;flex:none}
.subtask .detail{font-size:13px;color:var(--muted);padding:7px 4px 4px 27px;line-height:1.55}
.progress{height:5px;background:var(--border);border-radius:3px;margin:7px 0 2px 27px;overflow:hidden}
.progress i{display:block;height:100%;background:var(--accent);border-radius:3px;transition:width .3s}
.retry-btn{font-size:12.5px;border:1px solid var(--border);border-radius:8px;padding:4px 11px;margin:6px 0 2px 27px}
.retry-btn:hover{background:var(--hover)}
.studio-card{border:1px solid var(--border);background:var(--panel);border-radius:16px;padding:14px;margin:10px 0;display:flex;align-items:center;gap:12px;width:100%;text-align:left}
.studio-card:hover{background:var(--panel2)}
.studio-card .kind{font-size:11px;text-transform:uppercase;letter-spacing:.07em;color:var(--muted)}
.studio-card .ttl{font-weight:600;font-size:15px}
.transcript-card{border:1px solid var(--border);background:var(--panel);border-radius:22px;padding:12px 16px;margin:10px 0;max-width:92%}
.transcript-card .tc-head{display:flex;align-items:center;gap:9px;width:100%;text-align:left;font-size:15px;white-space:nowrap;min-height:44px}
.transcript-card .tc-head>*{flex:none}
.transcript-card .tc-head .tc-spacer{flex:1;min-width:0}
.tc-summary{font-size:14px;color:var(--muted);line-height:1.55;margin-top:7px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.search-hits{display:flex;flex-direction:column;gap:6px;margin-top:9px;max-width:560px}
.search-hit{display:flex;align-items:center;gap:9px;text-align:left;border:1px solid var(--border);background:var(--panel);border-radius:12px;padding:9px 12px;width:100%}
.search-hit:hover{background:var(--hover)}
.search-hit .ttl{display:block;font-weight:600;font-size:14px}
.search-hit .meta{display:block;color:var(--muted);font-size:12.5px;margin-top:1px}
.badge{font-size:11px;border:1px solid var(--border);border-radius:999px;padding:1px 8px;color:var(--muted);flex:none}
.tc-turn{font-size:14px;line-height:1.55;padding:6px 0;border-top:1px solid var(--border)}
.tc-turn .who{font-weight:600;font-size:12.5px}
.tc-turn .at{color:var(--muted);font-size:12px;margin-left:6px}
/* ---------- composer ---------- */
#composer-wrap{flex:none;padding:8px 14px calc(12px + env(safe-area-inset-bottom))}
#composer{max-width:740px;margin:0 auto;background:var(--panel);border:1px solid var(--border);border-radius:26px;padding:8px;display:flex;align-items:flex-end;gap:4px;position:relative}
#composer textarea{flex:1;background:none;border:none;resize:none;font-size:15.5px;line-height:1.45;padding:8px 6px;max-height:160px;min-width:0}
.comp-btn{width:36px;height:36px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:var(--muted);flex:none}
.comp-btn:hover{background:var(--hover);color:var(--text)}
.comp-btn svg{width:19px;height:19px}
#send-btn{background:var(--accent);color:var(--on-accent)}
#send-btn:hover{background:var(--accent);opacity:.88;color:var(--on-accent)}
#send-btn:disabled{opacity:.35;cursor:not-allowed}
#stop-btn{background:var(--accent);color:var(--on-accent);display:none}
#plus-menu{position:absolute;bottom:58px;left:8px;background:var(--panel2);border:1px solid var(--border);border-radius:14px;box-shadow:var(--shadow);padding:6px;min-width:230px;display:none;z-index:40}
#plus-menu.open{display:block}
#plus-menu button{display:flex;width:100%;text-align:left;padding:9px 11px;border-radius:9px;font-size:14px;gap:9px;align-items:center}
#plus-menu button:hover{background:var(--hover)}
#plus-menu .check{margin-left:auto;font-weight:700}
#temp-banner{max-width:740px;margin:0 auto 8px;font-size:13px;color:var(--muted);border:1px dashed var(--border);border-radius:12px;padding:8px 12px;display:none}
#edit-banner{max-width:740px;margin:0 auto 8px;font-size:13px;color:var(--muted);border:1px solid var(--border);border-radius:12px;padding:8px 12px;display:none;justify-content:space-between;gap:10px}
/* ---------- riwayat ---------- */
.group-card{border:1px solid var(--border);border-radius:16px;background:var(--panel);margin-bottom:12px;overflow:hidden}
.group-head{display:flex;align-items:center;gap:9px;width:100%;padding:13px 15px;text-align:left;font-weight:600;font-size:15px}
.group-head .count{color:var(--muted);font-size:12.5px;font-weight:400}
.thread-row{display:flex;align-items:center;gap:9px;padding:10px 15px;border-top:1px solid var(--border);width:100%;text-align:left}
.thread-row:hover{background:var(--hover)}
.thread-row .grow{flex:1;min-width:0}
.thread-row .ttl{display:block;font-size:14.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.thread-row .meta{display:block;font-size:12px;color:var(--muted)}
.chips{display:flex;gap:7px;flex-wrap:wrap;margin-bottom:14px}
.chip{border:1px solid var(--border);border-radius:999px;padding:6px 13px;font-size:13px;color:var(--muted)}
.chip.active{background:var(--accent);color:var(--on-accent);border-color:var(--accent);font-weight:600}
.chip.active .count{color:var(--on-accent)}
/* ---------- tugas ---------- */
#tugas-layout{display:grid;grid-template-columns:320px 1fr;gap:14px;max-width:1060px;margin:0 auto;padding:18px 16px 28px}
.task-item{border:1px solid var(--border);background:var(--panel);border-radius:14px;padding:12px 14px;width:100%;text-align:left;margin-bottom:9px}
.task-item:hover{background:var(--panel2)}
.task-item.selected{border-color:var(--muted);background:var(--panel2)}
.task-item .ttl{font-weight:600;font-size:14.5px;margin-bottom:3px}
.task-item .meta{font-size:12.5px;color:var(--muted);display:flex;gap:8px;align-items:center}
#task-detail{border:1px solid var(--border);background:var(--panel);border-radius:16px;padding:18px;min-height:300px}
.step-row{border-top:1px solid var(--border);padding:4px 0}
.step-head{display:flex;align-items:center;gap:10px;width:100%;text-align:left;padding:9px 6px;border-radius:10px;font-size:14.5px}
.step-head:hover{background:var(--hover)}
.step-head.selected{background:var(--panel2);font-weight:600}
.step-detail{background:var(--bg);border:1px solid var(--border);border-radius:12px;padding:13px 15px;margin:6px 0 10px;font-size:14px;line-height:1.6}
.step-detail .log{font-family:"JetBrains Mono",monospace;font-size:12.5px;color:var(--muted);white-space:pre-wrap;margin-top:8px}
.preview-box{border:1px solid var(--border);border-radius:10px;padding:11px 13px;margin-top:10px;background:var(--panel)}
.agent-list{margin-bottom:18px}
.agent-item{border:1px solid var(--border);background:var(--panel);border-radius:14px;padding:12px 14px;margin-bottom:9px}
.agent-item .ttl{font-weight:600;font-size:14.5px;margin-bottom:3px;word-break:break-word}
.agent-item .meta{font-size:12.5px;color:var(--muted);display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.agent-log{font-family:"JetBrains Mono",monospace;font-size:12px;color:var(--muted);white-space:pre-wrap;word-break:break-word;background:var(--bg);border:1px solid var(--border);border-radius:10px;padding:10px 12px;margin-top:9px;max-height:260px;overflow-y:auto;line-height:1.55}
.agent-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
.agent-actions .btn{padding:6px 12px;font-size:13px}
.subtask .agent-actions{margin-left:27px}
/* ---------- studio drawer ---------- */
#studio{position:fixed;top:0;right:0;height:100dvh;width:min(520px,100vw);background:var(--sidebar);border-left:1px solid var(--border);z-index:50;transform:translateX(105%);transition:transform .22s ease;display:flex;flex-direction:column;box-shadow:var(--shadow)}
#studio.open{transform:none}
#studio .st-head{display:flex;align-items:center;gap:8px;padding:13px 15px;border-bottom:1px solid var(--border)}
.mode-switch{display:flex;background:var(--panel);border:1px solid var(--border);border-radius:999px;padding:3px}
.mode-switch button{padding:5px 14px;border-radius:999px;font-size:13.5px;color:var(--muted)}
.mode-switch button.active{background:var(--accent);color:var(--on-accent);font-weight:600}
#studio-body{flex:1;overflow-y:auto;padding:16px}
.studio-item{border:1px solid var(--border);background:var(--panel);border-radius:13px;padding:11px 13px;width:100%;text-align:left;margin-bottom:8px}
.studio-item:hover{background:var(--panel2)}
.studio-item.selected{border-color:var(--muted)}
.field{margin-bottom:13px}
.field label{display:block;font-size:12px;color:var(--muted);margin-bottom:5px;text-transform:uppercase;letter-spacing:.06em}
.field input,.field textarea{width:100%}
.slide-nav{display:flex;align-items:center;gap:8px;margin:10px 0}
.slide-dots{display:flex;gap:5px;flex:1;justify-content:center}
.slide-dots button{width:9px;height:9px;border-radius:50%;background:var(--border);padding:0}
.slide-dots button.active{background:var(--accent)}
.visual-box{border:1px solid var(--border);border-radius:14px;background:var(--panel);display:flex;align-items:center;justify-content:center;text-align:center;padding:22px;margin-bottom:12px;font-family:"Plus Jakarta Sans",sans-serif;font-weight:600}
.variant-row{display:flex;gap:7px;flex-wrap:wrap;margin-bottom:12px}
.annotation{display:flex;gap:9px;align-items:flex-start;border:1px solid var(--border);border-radius:11px;padding:9px 11px;margin-bottom:7px;font-size:14px;background:var(--panel)}
.annotation.done .txt{text-decoration:line-through;color:var(--muted)}
.export-stub{border:1px dashed var(--border);border-radius:13px;padding:13px 15px;font-size:13.5px;color:var(--muted);line-height:1.6;margin-top:14px}
.btn{border:1px solid var(--border);border-radius:10px;padding:8px 15px;font-size:14px;background:var(--panel)}
.btn:hover{background:var(--hover)}
.btn.primary{background:var(--accent);color:var(--on-accent);border-color:var(--accent);font-weight:600}
/* ---------- call ---------- */
#call-overlay{position:fixed;z-index:80;display:none;flex-direction:column;align-items:center;background:var(--panel);border:1px solid var(--border);border-radius:20px;box-shadow:var(--shadow);padding:0 16px calc(14px + env(safe-area-inset-bottom));overflow:hidden}
#call-overlay.open{display:flex}
#call-overlay.full{inset:0!important;width:auto!important;height:auto!important;border-radius:0;border:none;background:var(--bg);padding:8px 18px calc(22px + env(safe-area-inset-bottom))}
#call-head{flex:none;width:calc(100% + 32px);margin:0 -16px;padding:11px 16px 9px;display:flex;align-items:center;gap:9px;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none;border-bottom:1px solid var(--border);font-weight:600;font-size:14px}
#call-head:active{cursor:grabbing}
#call-head .grip{width:34px;height:5px;border-radius:99px;background:var(--border);flex:none}
#call-head .hint{margin-left:auto;font-size:11.5px;color:var(--muted);font-weight:400}
#call-overlay.full #call-head{cursor:default}
#call-resize{position:absolute;right:1px;bottom:1px;width:28px;height:28px;cursor:nwse-resize;touch-action:none;z-index:2;background:linear-gradient(135deg,transparent 55%,var(--muted) 55%,var(--muted) 62%,transparent 62%,transparent 72%,var(--muted) 72%,var(--muted) 79%,transparent 79%);border-bottom-right-radius:18px;opacity:.75}
#call-overlay.full #call-resize{display:none}
#call-orb{width:84px;height:84px;flex:none;border-radius:50%;background:var(--panel2);border:2px solid var(--border);display:flex;align-items:center;justify-content:center;font-size:36px;font-weight:700;font-family:"Plus Jakarta Sans",sans-serif;margin-top:14px;transition:transform .2s,border-color .2s}
#call-orb.speaking{border-color:var(--accent);transform:scale(1.05)}
#call-overlay.full #call-orb{width:132px;height:132px;font-size:52px;margin-top:26px}
#call-timer{font-family:"JetBrains Mono",monospace;font-size:19px;margin-top:16px}
#call-status{margin-top:9px}
#speaking-ind{font-size:13px;color:var(--muted);height:19px;margin-top:5px}
#wave{margin-top:12px}
#call-turns{flex:1;overflow-y:auto;width:100%;margin-top:12px;min-height:0}
#call-overlay.full #call-turns{max-width:560px}
.call-turn{font-size:14.5px;line-height:1.55;padding:7px 12px;border-radius:13px;background:var(--panel);margin-bottom:7px}
.call-turn.anda{background:var(--bubble);margin-left:44px}
.call-turn.luma{margin-right:44px}
.call-turn .who{font-size:11px;color:var(--muted);display:block}
.msg.provisional{opacity:.65;font-style:italic}
.voice-note{font-size:11.5px;color:var(--muted);margin-top:3px}
.msg.user .voice-note{text-align:right}
#sidebar-scrim{display:none}
.call-turn.interim{opacity:.6;font-style:italic}
#call-controls{display:flex;gap:8px;flex:none;align-items:center;margin-top:14px;flex-wrap:wrap;justify-content:center}
.call-btn{border:1px solid var(--border);background:var(--panel);border-radius:999px;padding:9px 14px;font-size:13.5px;display:flex;gap:8px;align-items:center}
.call-btn svg{width:17px;height:17px}
.call-btn.end{background:var(--danger);border-color:var(--danger);color:#fff;font-weight:600}
#split-bar{display:none;flex:none;margin:10px 14px 0;border:1px solid var(--border);background:var(--panel);border-radius:16px;padding:10px 14px;align-items:center;gap:11px}
#split-bar.open{display:flex}
#split-bar .grow{flex:1;min-width:0}
#split-bar .last{font-size:13px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* Compact floating call cluster: ONE combined vertical pill —
   L avatar at top, timer badge, then end/mute/expand in the same
   rounded container. Small footprint, chat usable behind. */
#orb{position:fixed;z-index:90;display:none;flex-direction:column;align-items:center;gap:2px;width:56px;background:var(--panel);border:1px solid var(--border);border-radius:999px;box-shadow:var(--shadow);padding:6px;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none}
#orb.open{display:flex}
#orb:active{cursor:grabbing}
#orb-avatar{position:relative;width:44px;height:44px;flex:none;border-radius:50%;background:#171717;color:#f6f6f6;border:2px solid var(--border);display:flex;align-items:center;justify-content:center;transition:transform .2s,border-color .2s}
#orb-avatar .l{font-size:20px;font-weight:700;line-height:1;font-family:"Plus Jakarta Sans",sans-serif}
#orb-avatar .dot{position:absolute;top:1px;right:1px;width:9px;height:9px;border-radius:50%;background:#f6f6f6;border:2px solid #171717;animation:pulse 1.2s infinite}
#orb.speaking #orb-avatar{border-color:var(--accent);transform:scale(1.06)}
#orb-status{font-size:10px;font-family:"JetBrains Mono",monospace;color:var(--muted);background:var(--panel2);border-radius:999px;padding:1px 6px;line-height:1.4;white-space:nowrap}
.orb-sep{width:24px;height:1px;background:var(--border);margin:3px 0;flex:none}
.orb-btn{width:44px;height:44px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:var(--text)}
.orb-btn:hover{background:var(--hover)}
.orb-btn svg{width:21px;height:21px}
.orb-btn.end{color:var(--danger)}
.orb-btn.end svg{transform:rotate(135deg)}
.orb-btn.muted{background:var(--accent);color:var(--on-accent)}
/* ---------- bottom nav / modal / toast ---------- */
#bottom-nav{display:flex;flex:none;justify-content:center;gap:4px;border-top:1px solid var(--border);background:var(--sidebar);padding:6px 8px calc(6px + env(safe-area-inset-bottom))}
#bottom-nav button{flex:0 1 140px;display:flex;flex-direction:column;align-items:center;gap:2px;font-size:11px;color:var(--muted);padding:6px 0;border-radius:10px;position:relative}
#bottom-nav button.active{color:var(--text);font-weight:600}
#bottom-nav svg{width:21px;height:21px}
#bottom-nav .nb-badge{position:absolute;top:2px;right:calc(50% - 19px);background:var(--accent);color:var(--on-accent);font-size:10px;font-weight:700;border-radius:999px;min-width:17px;height:17px;display:flex;align-items:center;justify-content:center;padding:0 4px}
#modal-back{position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:100;display:none;align-items:center;justify-content:center;padding:18px}
#modal-back.open{display:flex}
#modal{background:var(--panel2);border:1px solid var(--border);border-radius:18px;padding:20px;width:min(420px,100%);box-shadow:var(--shadow)}
#modal h3{font-size:17px;margin-bottom:8px}
#modal p{font-size:14px;color:var(--muted);line-height:1.55;margin-bottom:14px}
#modal .row{display:flex;gap:9px;justify-content:flex-end;margin-top:16px}
#modal input,#modal select{width:100%;margin-bottom:10px}
:root{--composer-height:96px}
#toast-stack{position:fixed;top:calc(12px + env(safe-area-inset-top));left:50%;transform:translateX(-50%);z-index:110;display:flex;flex-direction:column;align-items:center;gap:8px;pointer-events:none;width:max-content;max-width:calc(100vw - 24px)}
.toast-item{background:var(--accent);color:var(--on-accent);border-radius:999px;padding:10px 19px;font-size:14px;font-weight:500;opacity:0;transform:translateY(-8px);transition:all .22s;max-width:calc(100vw - 24px);text-align:center;display:flex;align-items:center;gap:12px;pointer-events:auto;box-shadow:var(--shadow)}
.toast-item.show{opacity:1;transform:none}
.toast-item .toast-action{font-weight:700;text-decoration:underline;text-underline-offset:3px;padding:2px 4px;flex:none}
#modal .impact{border:1px solid var(--border);border-radius:12px;padding:11px 14px;margin-bottom:6px;background:var(--panel)}
#modal .impact li{font-size:13.5px;color:var(--muted);line-height:1.6;margin-left:16px}
#modal .btn.danger{background:var(--danger);border-color:var(--danger);color:#fff;font-weight:600}
#login-gate{position:fixed;inset:0;background:var(--bg);z-index:200;display:none;align-items:center;justify-content:center;padding:20px}
#login-gate.show{display:flex}
#login-gate.setup #login-pass,#login-gate.setup #login-btn{display:none}
.login-card{width:min(360px,100%);background:var(--panel);border:1px solid var(--border);border-radius:18px;padding:28px;box-shadow:var(--shadow)}
.login-card .logo{width:44px;height:44px;font-size:20px;border-radius:12px;margin-bottom:14px}
.login-card h1{font-size:20px;margin-bottom:6px}
.login-card p{color:var(--muted);font-size:14px;margin-bottom:16px;line-height:1.5}
.login-card input{width:100%;margin-bottom:12px}
.login-card button{width:100%;background:var(--accent);color:var(--on-accent);border-radius:10px;padding:11px;font-weight:600}
.login-err{color:var(--danger-text);font-size:13px;min-height:18px;margin-bottom:8px}
#login-pass:focus-visible,#login-btn:focus-visible,button:focus-visible{outline:2px solid var(--muted);outline-offset:2px}
@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}
}
.settings-row{display:flex;align-items:center;justify-content:space-between;gap:14px;border:1px solid var(--border);background:var(--panel);border-radius:15px;padding:15px 17px;margin-bottom:11px}
.settings-row .desc{font-size:13px;color:var(--muted);margin-top:2px;line-height:1.5}
@media (max-width:767px){
  #sidebar{position:fixed;top:0;left:0;height:100dvh;transform:translateX(-105%);transition:transform .22s ease;width:272px!important;box-shadow:var(--shadow);z-index:95}
  #sidebar.mobile-open{transform:none}
  #sidebar-scrim{display:block;position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:94;opacity:0;pointer-events:none;transition:opacity .22s ease}
  #sidebar-scrim.open{opacity:1;pointer-events:auto}
  #sidebar.hidden{display:flex}
  #hamburger{display:inline-flex}
  #breadcrumb{display:none}
  #sidebar-toggle{display:none}
  #brand-center{display:none}
  #panggil-btn{margin-left:auto}
  #bottom-nav{display:flex}
  .starter-grid{grid-template-columns:1fr}
  #tugas-layout{grid-template-columns:1fr}
  #studio{width:100vw}
}
</style>
</head>
<body class="auth-pending">
<div id="app">
  <aside id="sidebar" aria-label="Sidebar percakapan"></aside>
  <div id="sidebar-scrim" aria-hidden="true"></div>
  <div id="main">
    <header id="topbar">
      <button class="icon-btn" id="hamburger" aria-label="Buka menu" aria-expanded="false" aria-controls="sidebar"></button>
      <button class="icon-btn" id="sidebar-toggle" aria-label="Perkecil sidebar (Ctrl+B)"></button>
      <div id="breadcrumb"></div>
      <div id="brand-center"><span class="logo">L</span><span>Luma</span></div>
      <button id="panggil-btn"><span class="dot"></span><span id="panggil-ic"></span><span>Panggil</span></button>
    </header>
    <div id="split-bar"></div>
    <main id="view"></main>
    <div id="composer-wrap">
      <div id="temp-banner">Chat sementara — pesan tidak disimpan di perangkat ini.</div>
      <div id="edit-banner"><span>Mengedit pesan terakhir</span><button id="edit-cancel">Batal</button></div>
      <div id="composer">
        <div id="plus-menu"></div>
        <button class="comp-btn" id="plus-btn" aria-label="Menu lampiran dan lainnya" aria-expanded="false" aria-controls="plus-menu"></button>
        <textarea id="composer-input" rows="1" placeholder="Tulis pesan untuk Luma..." aria-label="Tulis pesan untuk Luma"></textarea>
        <button class="comp-btn" id="mic-btn" aria-label="Dikte suara ke teks"></button>
        <button class="comp-btn" id="stop-btn" aria-label="Hentikan jawaban"></button>
        <button class="comp-btn" id="send-btn" aria-label="Kirim pesan" disabled></button>
      </div>
    </div>
    <nav id="bottom-nav" aria-label="Navigasi utama"></nav>
  </div>
</div>
<aside id="studio" aria-label="Studio"></aside>
<div id="call-overlay" role="dialog" aria-label="Jendela panggilan Luma">
  <div id="call-head"><span class="grip"></span><span>Panggilan Luma</span><span class="hint">seret untuk memindahkan</span></div>
  <div id="call-orb">L</div>
  <div id="call-timer">00:00</div>
  <div id="call-status" aria-live="polite"></div>
  <div id="speaking-ind"></div>
  <canvas id="wave" width="280" height="44" aria-hidden="true"></canvas>
  <div id="call-turns"></div>
  <div id="call-controls"></div>
  <div id="call-resize" aria-hidden="true"></div>
</div>
<div id="orb" role="group" aria-label="Panggilan Luma melayang">
  <button id="orb-avatar" aria-hidden="true" tabindex="-1" title="Perbesar panggilan"><span class="dot"></span><span class="l">L</span></button>
  <span id="orb-status">00:00</span>
  <span class="orb-sep"></span>
  <button class="orb-btn end" id="orb-end" aria-label="Akhiri panggilan"></button>
  <button class="orb-btn" id="orb-mute" aria-label="Bisukan mikrofon" aria-pressed="false"></button>
  <button class="orb-btn" id="orb-expand" aria-label="Perbesar panggilan"></button>
</div>
<div id="modal-back"><div id="modal" role="dialog" aria-modal="true" tabindex="-1"></div></div>
<div id="toast-stack" aria-live="polite"></div>
<div id="login-gate" role="dialog" aria-modal="true" aria-labelledby="login-title" aria-describedby="login-desc">
  <div class="login-card">
    <div class="logo">L</div>
    <h1 id="login-title" tabindex="-1">Masuk ke Luma</h1>
    <p id="login-desc">Aplikasi ini dilindungi kata sandi. Masukkan kata sandi untuk melanjutkan.</p>
    <div class="login-err" id="login-err" role="alert"></div>
    <input type="password" id="login-pass" placeholder="Kata sandi" aria-label="Kata sandi" autocomplete="current-password">
    <button id="login-btn">Masuk</button>
  </div>
</div>
<script>
"use strict";
/* ================= icons ================= */
function ic(p){return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+p+'</svg>';}
var ICON={
 phone:ic('<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.37 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.33 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>'),
 mic:ic('<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/>'),
 micOff:ic('<line x1="2" y1="2" x2="22" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2"/><path d="M5 10v2a7 7 0 0 0 12 5"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/><line x1="12" y1="19" x2="12" y2="22"/>'),
 plus:ic('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>'),
 send:ic('<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>'),
 stop:ic('<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>'),
 search:ic('<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.5" y2="16.5"/>'),
 pin:ic('<path d="M12 17v5"/><path d="M9 3h6l1 7 3 3H5l3-3z"/>'),
 trash:ic('<path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>'),
 edit:ic('<path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/>'),
 copy:ic('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
 volume:ic('<polygon points="11 5 6 9 2 9 2 15 6 15 11 19" fill="currentColor" stroke="none"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/>'),
 x:ic('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>'),
 chevD:ic('<polyline points="6 9 12 15 18 9"/>'),
 chevR:ic('<polyline points="9 6 15 12 9 18"/>'),
 chevL:ic('<polyline points="15 6 9 12 15 18"/>'),
 menu:ic('<line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/>'),
 panel:ic('<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/>'),
 chat:ic('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>'),
 history:ic('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><polyline points="12 7 12 12 15.5 14"/>'),
 tasks:ic('<polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>'),
 gear:ic('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.9 2.9l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.9-2.9l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.9-2.9l.1.1a1.7 1.7 0 0 0 1.9.3h0a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 1 1.5h0a1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.9 2.9l-.1.1a1.7 1.7 0 0 0-.3 1.9v0a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.4 1z"/>'),
 folder:ic('<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>'),
 layers:ic('<polygon points="12 2 2 7 12 12 22 7"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>'),
 check:ic('<polyline points="20 6 9 17 4 12"/>'),
 alert:ic('<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>'),
 clock:ic('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>'),
 refresh:ic('<polyline points="23 4 23 10 17 10"/><path d="M20.5 15a9 9 0 1 1-2-9.4L23 10"/>'),
 loader:ic('<line x1="12" y1="2" x2="12" y2="6"/><line x1="12" y1="18" x2="12" y2="22"/><line x1="4.9" y1="4.9" x2="7.8" y2="7.8"/><line x1="16.2" y1="16.2" x2="19.1" y2="19.1"/><line x1="2" y1="12" x2="6" y2="12"/><line x1="18" y1="12" x2="22" y2="12"/><line x1="4.9" y1="19.1" x2="7.8" y2="16.2"/><line x1="16.2" y1="7.8" x2="19.1" y2="4.9"/>'),
 minimize:ic('<polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/>'),
 maximize:ic('<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>'),
 split:ic('<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="12" x2="21" y2="12"/>'),
 move:ic('<polyline points="5 9 2 12 5 15"/><polyline points="9 5 12 2 15 5"/><polyline points="15 19 12 22 9 19"/><polyline points="19 9 22 12 19 15"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/>'),
 sun:ic('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
 moon:ic('<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/>'),
 file:ic('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>'),
 download:ic('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>')
};
var STATUS_LABEL={antre:"Antre",menunggu:"Menunggu",berjalan:"Berjalan",selesai:"Selesai",gagal:"Gagal",dihentikan:"Dihentikan"};
function statusIcon(s){
  if(s==="selesai")return ICON.check;
  if(s==="berjalan")return '<span class="spin" style="display:inline-flex">'+ICON.loader+'</span>';
  if(s==="gagal")return ICON.alert;
  if(s==="dihentikan")return ICON.stop;
  return ICON.clock;
}
/* ================= utils ================= */
function $(sel,root){return (root||document).querySelector(sel);}
function el(tag,cls,html){var e=document.createElement(tag);if(cls)e.className=cls;if(html!=null)e.innerHTML=html;return e;}
function esc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}
function uid(p){return (p||"id")+"-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2,8);}
function fmtClock(sec){sec=Math.max(0,Math.floor(sec));var m=Math.floor(sec/60),s=sec%60;return (m<10?"0":"")+m+":"+(s<10?"0":"")+s;}
function fmtTime(ts){var d=new Date(ts);return (d.getHours()<10?"0":"")+d.getHours()+":"+(d.getMinutes()<10?"0":"")+d.getMinutes();}
function toast(msg,opts){
  var stack=$("#toast-stack");if(!stack)return;
  while(stack.children.length>=2){ /* cap 2: evict synchronously,
    oldest non-action first so an Urungkan toast is preserved */
    var old=null;
    for(var i=0;i<stack.children.length;i++){
      if(!stack.children[i]._hasAction){old=stack.children[i];break;}}
    if(!old)old=stack.firstChild;
    if(old._evict)old._evict();else old.remove();}
  var t=document.createElement("div");t.className="toast-item";
  var span=document.createElement("span");span.textContent=msg;t.appendChild(span);
  var hasAction=!!(opts&&opts.actionLabel&&opts.onAction);
  if(hasAction){
    var b=document.createElement("button");
    b.className="toast-action";b.textContent=opts.actionLabel;
    b.onclick=function(){dismiss();opts.onAction();};
    t.appendChild(b);
  }
  stack.appendChild(t);
  requestAnimationFrame(function(){t.classList.add("show");});
  var duration=(opts&&opts.duration)||2600,remaining=duration,started=0,timer=null;
  var hovered=false,focused=false,paused=false,dismissed=false;
  t._hasAction=hasAction;
  function dismiss(){if(dismissed)return;dismissed=true;
    clearTimeout(timer);timer=null;t.classList.remove("show");
    setTimeout(function(){t.remove();},230);}
  t._dismiss=dismiss;
  /* Eviction must shrink the stack now: animated dismiss() removes
     after 230ms, which would spin the cap loop forever. */
  function evict(){dismissed=true;clearTimeout(timer);timer=null;t.remove();}
  t._evict=evict;
  function arm(){clearTimeout(timer);timer=null;
    if(dismissed||paused)return;
    started=Date.now();timer=setTimeout(dismiss,remaining);}
  function syncPause(){
    var want=hasAction&&(hovered||focused);
    if(want===paused)return; /* single pause state, no duplicate timers */
    paused=want;
    if(paused){clearTimeout(timer);timer=null;
      remaining=Math.max(600,remaining-(Date.now()-started));}
    else arm();
  }
  /* Urungkan must stay reachable: hover/focus pauses auto-dismiss. */
  t.addEventListener("mouseenter",function(){hovered=true;syncPause();});
  t.addEventListener("mouseleave",function(){hovered=false;syncPause();});
  t.addEventListener("focusin",function(){focused=true;syncPause();});
  t.addEventListener("focusout",function(){focused=false;syncPause();});
  arm();
}
function trackComposerHeight(){
  var c=$("#composer-wrap");if(!c)return;
  function apply(){document.documentElement.style.setProperty(
    "--composer-height",c.offsetHeight+"px");}
  apply();
  if(window.ResizeObserver)new ResizeObserver(apply).observe(c);
}
function copyText(text,msg){
  function done(){toast(msg||"Disalin");}
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text).then(done,function(){fallback();});}
  else fallback();
  function fallback(){var ta=document.createElement("textarea");ta.value=text;document.body.appendChild(ta);ta.select();try{document.execCommand("copy");done();}catch(e){toast("Gagal menyalin");}ta.remove();}
}
function highlight(text,q){
  var safe=esc(text);if(!q)return safe;
  var i=text.toLowerCase().indexOf(q.toLowerCase());if(i<0)return safe;
  return esc(text.slice(0,i))+"<mark>"+esc(text.slice(i,i+q.length))+"</mark>"+esc(text.slice(i+q.length));
}
/* ================= seed + state ================= */
${ACTION_CORE_JS}
var LS_KEY="luma_state_v1";
function seedState(){
  var now=Date.now();
  function st(title,status,detail,progress){return{id:uid("st"),title:title,status:status,detail:detail||"",progress:progress||0};}
  var spaces=[{id:"sp-kerja",name:"Kerja"},{id:"sp-pribadi",name:"Pribadi"},{id:"sp-riset",name:"Riset"}];
  var groups=[
    {id:"gr-operasional",spaceId:"sp-kerja",name:"Operasional Tim"},
    {id:"gr-klien",spaceId:"sp-kerja",name:"Klien & Produk"},
    {id:"gr-rencana",spaceId:"sp-pribadi",name:"Rencana"},
    {id:"gr-belanja",spaceId:"sp-pribadi",name:"Belanja"}
  ];
  function msg(role,text,minsAgo,extra){var m={id:uid("m"),role:role,text:text,ts:now-minsAgo*60000};if(extra)for(var k in extra)m[k]=extra[k];return m;}
  var threads=[
    {id:"th-jadwal",spaceId:"sp-pribadi",groupId:"gr-rencana",title:"Jadwal hari ini",pinned:true,updatedAt:now-32*60000,messages:[
      msg("user","Cek jadwal hari ini",40),
      msg("luma","Berikut jadwal Anda hari ini:\\n• 10:00 Standup Produk\\n• 12:30 Makan siang dengan Raka\\n• 15:00 Persiapan demo\\n\\nAda waktu kosong pukul 13:30–15:00. Mau saya blokir untuk fokus?",39,{subtasks:[
        st("Membaca kalender hari ini","selesai","3 acara ditemukan.",100),
        st("Menyusun ringkasan jadwal","selesai","Diurutkan berdasarkan waktu mulai.",100),
        st("Mencari celah waktu kosong","selesai","Celah terpanjang 13:30–15:00.",100)]})
    ]},
    {id:"th-standup",spaceId:"sp-kerja",groupId:"gr-operasional",title:"Catatan standup tim",pinned:false,updatedAt:now-3*3600000,messages:[
      msg("user","Ringkas catatan standup pagi ini",190),
      msg("luma","Standup hari ini: tim backend menyelesaikan migrasi database, tim mobile menunggu review desain, dan rilis beta dijadwalkan Kamis. Risiko utama: antrean review yang menumpuk.",189,{subtasks:[
        st("Mengumpulkan catatan standup","selesai","12 catatan terkumpul.",100),
        st("Menyusun ringkasan","selesai","Dikelompokkan per tim.",100)]})
    ]},
    {id:"th-nusantara",spaceId:"sp-kerja",groupId:"gr-klien",title:"Proposal Nusantara Pay",pinned:false,updatedAt:now-26*3600000,messages:[
      msg("user","Buat draf proposal untuk Nusantara Pay",1560),
      msg("luma","Draf proposal Nusantara Pay sudah saya siapkan di Studio. Fokusnya: integrasi pembayaran, SLA 99,9%, dan linimasa implementasi 6 minggu.",1558,{subtasks:[
        st("Menyusun kerangka proposal","selesai","5 bagian utama.",100),
        st("Menulis draf isi","selesai","Berbasis template klien sebelumnya.",100),
        st("Membuat dokumen Studio","selesai","Dokumen siap ditinjau.",100)],
        studioRef:{mode:"doc",itemId:"doc-proposal"}})
    ]},
    {id:"th-belanja",spaceId:"sp-pribadi",groupId:"gr-belanja",title:"Belanja mingguan",pinned:false,updatedAt:now-2*86400000,messages:[
      msg("user","Susun daftar belanja mingguan",2900),
      msg("luma","Daftar belanja mingguan: beras 5 kg, telur 1 tray, minyak goreng 2 liter, sayur segar, dan kopi. Satu langkah gagal karena stok minyak goreng tidak terkonfirmasi — silakan coba lagi.",2898,{subtasks:[
        st("Membaca daftar kebutuhan","selesai","9 item kebutuhan.",100),
        st("Mengecek stok dapur","gagal","Stok minyak goreng tidak terkonfirmasi.",40),
        st("Menyusun daftar belanja","selesai","Dikelompokkan per kategori.",100)]})
    ]},
    {id:"th-kafe",spaceId:"sp-pribadi",groupId:null,title:"Kafe tenang dekat SCBD",pinned:false,updatedAt:now-4*86400000,messages:[
      msg("user","Cari kafe tenang dekat SCBD buat kerja",5800),
      msg("luma","Tiga pilihan kafe tenang dekat SCBD dengan Wi-Fi cepat dan colokan: Kopi Senja (Jl. Sudirman), Ruang Baca Café, dan Titik Temu Coffee. Kopi Senja paling sepi di jam kerja.",5798,{subtasks:[
        st("Mencari kafe di sekitar SCBD","selesai","14 tempat ditemukan.",100),
        st("Memfilter yang tenang untuk kerja","selesai","3 pilihan terbaik.",100)]})
    ]},
    {id:"th-riset",spaceId:"sp-riset",groupId:null,title:"Riset asisten suara",pinned:false,updatedAt:now-6*86400000,messages:[
      msg("user","Apa saja pola interaksi asisten suara yang bagus?",8700),
      msg("luma","Pola yang terbukti bagus: barge-in (bisa menyela), transkrip yang tersimpan di thread, panggilan berjalan di latar belakang, dan konfirmasi eksplisit untuk aksi yang tidak bisa dibatalkan.",8698,{subtasks:[
        st("Mengumpulkan referensi","selesai","8 sumber ditinjau.",100),
        st("Menyusun pola interaksi","selesai","4 pola utama.",100)]})
    ]}
  ];
  var tasks=[
    {id:"task-laporan",title:"Laporan mingguan tim",createdAt:now-5*3600000,steps:[
      st("Mengumpulkan data aktivitas tim","selesai","Data 7 hari terakhir terkumpul dari 4 sumber.",100),
      st("Menyusun draf laporan","berjalan","Menulis bagian ringkasan eksekutif.",62),
      st("Memeriksa angka dan tautan","menunggu","Menunggu draf selesai.",0),
      st("Mengirim ke kanal tim","menunggu","Dikirim setelah pemeriksaan.",0)]},
    {id:"task-review",title:"Review desain mobile",createdAt:now-26*3600000,steps:[
      st("Membuka berkas desain terbaru","selesai","Versi 12 dibuka.",100),
      st("Memeriksa konsistensi komponen","selesai","3 inkonsistensi ditemukan.",100),
      st("Menulis catatan review","selesai","Catatan dibagikan ke tim desain.",100)]},
    {id:"task-belanja",title:"Belanja mingguan",createdAt:now-2*86400000,steps:[
      st("Membaca daftar kebutuhan","selesai","9 item kebutuhan.",100),
      st("Mengecek stok dapur","gagal","Stok minyak goreng tidak terkonfirmasi.",40),
      st("Menyusun daftar belanja","selesai","Dikelompokkan per kategori.",100)]}
  ];
  function ann(text,done){return{id:uid("an"),text:text,done:!!done};}
  var studio={
    docs:[
      {id:"doc-proposal",title:"Proposal Nusantara Pay",sections:[
        {id:uid("sec"),heading:"Ringkasan",body:"Nusantara Pay membutuhkan integrasi pembayaran yang andal dengan SLA 99,9% dan linimasa implementasi 6 minggu."},
        {id:uid("sec"),heading:"Solusi",body:"API pembayaran terpadu, dashboard pemantauan real-time, dan dukungan prioritas 24/7."},
        {id:uid("sec"),heading:"Linimasa",body:"Minggu 1–2: penyiapan. Minggu 3–4: integrasi. Minggu 5–6: pengujian dan peluncuran."}],
       annotations:[ann("Periksa angka SLA dengan tim infrastruktur.",false),ann("Tambahkan studi kasus klien serupa.",true)]},
      {id:"doc-agenda",title:"Agenda rapat besok",sections:[
        {id:uid("sec"),heading:"Pembuka",body:"Sambutan dan tujuan rapat."},
        {id:uid("sec"),heading:"Agenda utama",body:"1. Status rilis beta\\n2. Antrean review desain\\n3. Rencana kuartal berikutnya"}],
       annotations:[ann("Kirim agenda ke peserta sebelum pukul 17:00.",false)]}
    ],
    decks:[
      {id:"deck-review",title:"Review Desain",slides:[
        {id:uid("sl"),title:"Review Desain Mobile",body:"Ringkasan temuan dan rekomendasi.",notes:"Buka dengan konteks rilis beta."},
        {id:uid("sl"),title:"Temuan Utama",body:"3 inkonsistensi komponen, 2 masalah kontras.",notes:"Tunjukkan contoh layar sebelum/sesudah."},
        {id:uid("sl"),title:"Rekomendasi",body:"Samakan token warna dan jarak antar layar.",notes:"Estimasi pengerjaan 2 hari."},
        {id:uid("sl"),title:"Langkah Berikutnya",body:"Perbaikan minggu ini, review ulang Jumat.",notes:"Tutup dengan pembagian tugas."},
        {id:uid("sl"),title:"Terima Kasih",body:"Pertanyaan dan diskusi.",notes:"Siapkan tautan berkas desain."}],
       annotations:[ann("Slide 2 perlu tangkapan layar terbaru.",false)]},
      {id:"deck-jadwal",title:"Jadwal Hari Ini",slides:[
        {id:uid("sl"),title:"Jadwal Hari Ini",body:"10:00 Standup · 12:30 Makan siang · 15:00 Persiapan demo",notes:"Soroti celah fokus 13:30–15:00."},
        {id:uid("sl"),title:"Fokus Utama",body:"Persiapan demo adalah prioritas sore ini.",notes:"Siapkan materi sebelum pukul 14:30."},
        {id:uid("sl"),title:"Catatan",body:"Blokir waktu fokus bila disetujui.",notes:""},
        {id:uid("sl"),title:"Penutup",body:"Ringkasan dan tindak lanjut.",notes:""}],
       annotations:[]}
    ],
    visuals:[
      {id:"vis-arsitektur",title:"Diagram Arsitektur Suara",body:"Klien → Relay → Gemini Live\\ntranskrip + audio dua arah",variant:"Wide 16:9",layout:"Diagram",annotations:[ann("Tambahkan label latensi pada panah relay.",false)]},
      {id:"vis-poster",title:"Poster Peluncuran Luma",body:"LUMA\\nAsisten suara & chat\\nPanggil. Bicara. Selesai.",variant:"Portrait 3:4",layout:"Poster",annotations:[]}
    ]
  };
  return {
    spaces:spaces,groups:groups,threads:threads,tasks:tasks,studio:studio,
    prefs:{theme:"dark",sidebar:"expanded",activeSpaceId:"sp-pribadi",activeThreadId:"th-jadwal",view:"chat"}
  };
}
function normalizeState(raw){
  var seed=seedState();
  if(!raw||typeof raw!=="object")return lumaActEnsureRevs(seed);
  function arr(v,f){return Array.isArray(v)&&v.length?v:f;}
  var s={
    spaces:arr(raw.spaces,seed.spaces),
    groups:Array.isArray(raw.groups)?raw.groups:seed.groups,
    threads:arr(raw.threads,seed.threads),
    tasks:Array.isArray(raw.tasks)?raw.tasks:seed.tasks,
    studio:(raw.studio&&typeof raw.studio==="object")?{
      docs:Array.isArray(raw.studio.docs)?raw.studio.docs:seed.studio.docs,
      decks:Array.isArray(raw.studio.decks)?raw.studio.decks:seed.studio.decks,
      visuals:Array.isArray(raw.studio.visuals)?raw.studio.visuals:seed.studio.visuals
    }:seed.studio,
    prefs:Object.assign({},seed.prefs,(raw.prefs&&typeof raw.prefs==="object")?raw.prefs:{}),
    actionLedger:Array.isArray(raw.actionLedger)?raw.actionLedger.slice(-200):[]
  };
  var validStatus={antre:1,menunggu:1,berjalan:1,selesai:1,gagal:1,dihentikan:1};
  s.threads.forEach(function(t){
    if(!Array.isArray(t.messages))t.messages=[];
    t.messages.forEach(function(m){
      if(Array.isArray(m.subtasks))m.subtasks.forEach(function(x){
        if(!validStatus[x.status])x.status="menunggu";
        if(typeof x.progress!=="number")x.progress=0;
        if(x.status==="berjalan"||x.status==="antre")x.status="menunggu";
      });
    });
  });
  s.tasks.forEach(function(t){
    if(!Array.isArray(t.steps))t.steps=[];
    t.steps.forEach(function(x){
      if(!validStatus[x.status])x.status="menunggu";
      if(typeof x.progress!=="number")x.progress=0;
      if(x.status==="berjalan"||x.status==="antre")x.status="menunggu";
    });
  });
  if(!s.spaces.some(function(x){return x.id===s.prefs.activeSpaceId;}))s.prefs.activeSpaceId=s.spaces[0].id;
  if(!s.threads.some(function(x){return x.id===s.prefs.activeThreadId;})){
    var inSpace=s.threads.filter(function(x){return x.spaceId===s.prefs.activeSpaceId;});
    s.prefs.activeThreadId=(inSpace[0]||s.threads[0]||{}).id||null;
  }
  if(["chat","riwayat","tugas","pengaturan"].indexOf(s.prefs.view)<0)s.prefs.view="chat";
  if(["expanded","mini","hidden"].indexOf(s.prefs.sidebar)<0)s.prefs.sidebar="expanded";
  if(s.prefs.theme!=="light")s.prefs.theme="dark";
  return lumaActEnsureRevs(s);
}
var state;
try{state=normalizeState(JSON.parse(localStorage.getItem(LS_KEY)||"null"));}
catch(e){state=lumaActEnsureRevs(seedState());}
var temporaryThread=null; /* never persisted */
var lastSavedJson=null;
function save(){
  try{
    /* Provisional voice bubbles are live-only: never persisted. */
    var copy=JSON.parse(JSON.stringify(state));
    copy.threads.forEach(function(t){
      t.messages=(t.messages||[]).filter(function(m){return !m.provisional;});
    });
    var json=JSON.stringify(copy);
    if(json===lastSavedJson)return; /* no mutation: no overwrite */
    lastSavedJson=json;
    localStorage.setItem(LS_KEY,json);
  }catch(e){}
}
/* Multi-tab: adopt another tab's saved state instead of clobbering
   it on the next poll/save. Provisional voice bubbles survive. */
window.addEventListener("storage",function(e){
  if(e.key!==LS_KEY||!e.newValue||e.newValue===lastSavedJson)return;
  try{
    var prov=[];
    state.threads.forEach(function(t){
      (t.messages||[]).forEach(function(m){
        if(m.provisional)prov.push({threadId:t.id,msg:m});});});
    state=normalizeState(JSON.parse(e.newValue));
    lastSavedJson=e.newValue;
    prov.forEach(function(p){
      var t=threadById(p.threadId);
      if(t&&!t.messages.some(function(m){return m.id===p.msg.id;}))
        t.messages.push(p.msg);});
    render();
  }catch(err){}
});
function activeSpace(){return state.spaces.filter(function(s){return s.id===state.prefs.activeSpaceId;})[0]||state.spaces[0];}
function activeThread(){
  if(temporaryThread&&state.prefs.activeThreadId===temporaryThread.id)return temporaryThread;
  return state.threads.filter(function(t){return t.id===state.prefs.activeThreadId;})[0]||null;
}
function threadById(id){
  if(temporaryThread&&temporaryThread.id===id)return temporaryThread;
  return state.threads.filter(function(t){return t.id===id;})[0]||null;
}
function spaceThreads(spaceId){return state.threads.filter(function(t){return t.spaceId===spaceId;});}
function spaceGroups(spaceId){return state.groups.filter(function(g){return g.spaceId===spaceId;});}
/* ================= modal ================= */
var modalReturnFocus=null,modalIsOpen=false,modalDismiss=null;
function modalFocusable(el){
  if(!el||el.disabled||el.tabIndex<0||el.hidden||el.type==="hidden")return false;
  if(el.getAttribute&&el.getAttribute("aria-hidden")==="true")return false;
  if(el.closest&&el.closest("[hidden],[aria-hidden='true']"))return false;
  if(typeof el.offsetWidth==="number"&&typeof el.offsetHeight==="number"&&!el.offsetWidth&&!el.offsetHeight)return false;
  if(typeof getComputedStyle==="function"){try{var cs=getComputedStyle(el);if(cs&&(cs.display==="none"||cs.visibility==="hidden"||cs.visibility==="collapse"))return false;}catch(e){}}
  return true;
}
function openModal(html,onDismiss){
  var m=$("#modal");
  if(!modalIsOpen){
    var ae=document.activeElement;
    modalReturnFocus=(ae&&ae!==document.body&&ae!==m&&typeof ae.focus==="function"&&!(m.contains&&m.contains(ae)))?ae:null;
  }
  modalIsOpen=true;
  modalDismiss=(typeof onDismiss==="function")?onDismiss:null;
  m.innerHTML=html;
  var h=m.querySelector("h3");
  if(h){h.id="modal-title";m.setAttribute("aria-labelledby","modal-title");}
  else m.removeAttribute("aria-labelledby");
  $("#modal-back").classList.add("open");
  m.onkeydown=function(e){
    if(e.key==="Escape"){e.preventDefault();if(e.stopPropagation)e.stopPropagation();dismissModal();return;}
    if(e.key!=="Tab")return;
    var f=Array.prototype.slice.call(m.querySelectorAll("button,input,select,textarea,[tabindex]")).filter(modalFocusable);
    if(!f.length){e.preventDefault();m.focus();return;}
    var first=f[0],last=f[f.length-1];
    if(e.shiftKey&&(document.activeElement===first||document.activeElement===m||f.indexOf(document.activeElement)<0)){e.preventDefault();last.focus();}
    else if(!e.shiftKey&&(document.activeElement===last||f.indexOf(document.activeElement)<0)){e.preventDefault();first.focus();}
  };
  var inp=null;
  var fields=m.querySelectorAll("input,select");
  for(var i=0;i<fields.length;i++){if(modalFocusable(fields[i])){inp=fields[i];break;}}
  if(inp)setTimeout(function(){if(modalIsOpen){inp.focus();if(inp.select)inp.select();}},30);
  else setTimeout(function(){if(modalIsOpen)m.focus();},30);
}
function dismissModal(){if(modalDismiss){var d=modalDismiss;modalDismiss=null;d();}else closeModal();}
function closeModal(){
  if(!modalIsOpen)return;
  modalIsOpen=false;modalDismiss=null;
  $("#modal-back").classList.remove("open");
  $("#modal").innerHTML="";
  var target=modalReturnFocus;modalReturnFocus=null;
  if(!(target&&target.isConnected!==false&&!target.disabled&&typeof target.focus==="function")){
    target=$("#composer-input");
  }
  if(target&&typeof target.focus==="function"&&target.isConnected!==false)target.focus();
}
$("#modal-back").addEventListener("click",function(e){if(e.target===this)dismissModal();});
function promptModal(title,label,value,confirmLabel,onOk){
  openModal("<h3>"+esc(title)+"</h3><label for='modal-input' style='font-size:13px;color:var(--muted)'>"+esc(label)+"</label>"+
    "<input id='modal-input' value='"+esc(value||"")+"' style='margin-top:6px'>"+
    "<div class='row'><button class='btn' id='modal-cancel'>Batal</button>"+
    "<button class='btn primary' id='modal-ok'>"+esc(confirmLabel||"Simpan")+"</button></div>");
  $("#modal-cancel").onclick=closeModal;
  function ok(){var v=$("#modal-input").value.trim();if(!v){toast("Nama tidak boleh kosong");return;}closeModal();onOk(v);}
  $("#modal-ok").onclick=ok;
  $("#modal-input").addEventListener("keydown",function(e){if(e.key==="Enter")ok();});
}
function confirmModal(title,body,confirmLabel,onOk){
  openModal("<h3>"+esc(title)+"</h3><p>"+esc(body)+"</p>"+
    "<div class='row'><button class='btn' id='modal-cancel'>Batal</button>"+
    "<button class='btn primary' id='modal-ok'>"+esc(confirmLabel||"Ya, lanjutkan")+"</button></div>");
  $("#modal-cancel").onclick=closeModal;
  $("#modal-ok").onclick=function(){closeModal();onOk();};
}
function setMobileSidebar(open){
  $("#sidebar").classList.toggle("mobile-open",!!open);
  var scrim=$("#sidebar-scrim");
  if(scrim)scrim.classList.toggle("open",!!open);
  var hb=$("#hamburger");
  if(hb)hb.setAttribute("aria-expanded",open?"true":"false");
}
/* ================= navigation ================= */
var searchQuery="";
function setView(v){state.prefs.view=v;save();render();}
function openThread(id){
  var t=threadById(id);if(!t)return;
  state.prefs.activeThreadId=id;
  if(t.spaceId)state.prefs.activeSpaceId=t.spaceId;
  state.prefs.view="chat";save();render();
  setMobileSidebar(false);
  scrollChatBottom();
}
function scrollChatBottom(){var v=$("#view");requestAnimationFrame(function(){v.scrollTop=v.scrollHeight;});}
function newThread(spaceId,groupId,temporary){
  var t={id:uid("th"),spaceId:spaceId||state.prefs.activeSpaceId,groupId:groupId||null,
    title:temporary?"Chat sementara":"Percakapan baru",pinned:false,updatedAt:Date.now(),messages:[]};
  if(temporary){temporaryThread=t;}
  else{state.threads.unshift(t);}
  state.prefs.activeThreadId=t.id;state.prefs.view="chat";save();render();
  setMobileSidebar(false);
  $("#composer-input").focus();
  return t;
}
/* ================= sidebar ================= */
function threadMatches(t,q){
  q=q.toLowerCase();
  if(t.title.toLowerCase().indexOf(q)>=0)return{hit:true,snippet:null};
  for(var i=0;i<t.messages.length;i++){
    var m=t.messages[i];
    var text=m.transcript?m.transcript.turns.map(function(x){return x.text;}).join(" "):m.text;
    if(text&&text.toLowerCase().indexOf(q)>=0){
      var idx=text.toLowerCase().indexOf(q);
      var start=Math.max(0,idx-24);
      return{hit:true,snippet:(start>0?"…":"")+text.slice(start,idx+q.length+36)+"…"};
    }
  }
  return{hit:false};
}
function rowActions(t){
  return "<span class='row-actions'>"+
    "<button class='icon-btn' data-act='pin' data-id='"+t.id+"' title='"+(t.pinned?"Lepas sematan":"Sematkan")+"' aria-label='Sematkan'>"+ICON.pin+"</button>"+
    "<button class='icon-btn' data-act='rename' data-id='"+t.id+"' title='Ubah nama' aria-label='Ubah nama'>"+ICON.edit+"</button>"+
    "<button class='icon-btn' data-act='move' data-id='"+t.id+"' title='Pindah grup/ruang' aria-label='Pindah'>"+ICON.move+"</button>"+
    "<button class='icon-btn' data-act='delete' data-id='"+t.id+"' title='Hapus percakapan' aria-label='Hapus'>"+ICON.trash+"</button></span>";
}
function renderSidebar(){
  var sb=$("#sidebar");
  sb.className=state.prefs.sidebar==="mini"?"mini":(state.prefs.sidebar==="hidden"?"hidden":"");
  if(window.innerWidth<768)sb.classList.remove("mini","hidden");
  var space=activeSpace();
  var html="<div class='sb-head'><span class='logo'>L</span><span class='sb-title display' style='font-weight:700;font-size:17px'>Luma</span>"+
    "<span style='flex:1'></span>"+
    "<button class='icon-btn' id='sb-new' title='Percakapan baru' aria-label='Percakapan baru'>"+ICON.plus+"</button></div>";
  html+="<div class='sb-scroll'>";
  html+="<div class='search-box'>"+ICON.search+"<input id='sb-search' placeholder='Cari percakapan...' value='"+esc(searchQuery)+"'></div>";
  /* spaces */
  html+="<div class='sb-section'><div class='sb-label'><span>Spaces</span><button id='sb-add-space' title='Space baru' aria-label='Space baru'>+</button></div>";
  state.spaces.forEach(function(s){
    html+="<div class='sb-item"+(s.id===space.id?" active":"")+"'><button class='sb-main' data-space='"+s.id+"'>"+ICON.layers+
      "<span class='grow'>"+esc(s.name)+"</span><span class='count'>"+spaceThreads(s.id).length+"</span></button>"+
      "<span class='row-actions'>"+
      "<button class='icon-btn' data-space-rename='"+s.id+"' title='Ubah nama space' aria-label='Ubah nama space'>"+ICON.edit+"</button>"+
      "<button class='icon-btn' data-space-delete='"+s.id+"' title='Hapus space' aria-label='Hapus space'>"+ICON.trash+"</button></span></div>";
  });
  html+="</div>";
  /* groups */
  html+="<div class='sb-section'><div class='sb-label'><span>Grup · "+esc(space.name)+"</span><button id='sb-add-group' title='Grup baru' aria-label='Grup baru'>+</button></div>";
  spaceGroups(space.id).forEach(function(g){
    var n=spaceThreads(space.id).filter(function(t){return t.groupId===g.id;}).length;
    html+="<div class='sb-item'>"+ICON.folder+"<span class='grow'>"+esc(g.name)+"</span><span class='count'>"+n+"</span>"+
      "<span class='row-actions'>"+
      "<button class='icon-btn' data-group-rename='"+g.id+"' title='Ubah nama grup'>"+ICON.edit+"</button>"+
      "<button class='icon-btn' data-group-delete='"+g.id+"' title='Hapus grup'>"+ICON.trash+"</button></span></div>";
  });
  html+="</div>";
  /* threads */
  var threads=spaceThreads(space.id).slice().sort(function(a,b){
    if(a.pinned!==b.pinned)return a.pinned?-1:1;
    return b.updatedAt-a.updatedAt;
  });
  var q=searchQuery.trim();
  html+="<div class='sb-section'><div class='sb-label'><span>"+(q?"Hasil pencarian":"Thread")+"</span></div>";
  var shown=0;
  threads.forEach(function(t){
    var m=q?threadMatches(t,q):{hit:true};
    if(!m.hit)return;
    shown++;
    html+="<div class='sb-item"+(t.id===state.prefs.activeThreadId?" active":"")+"'><button class='sb-main' data-thread='"+t.id+"'>"+
      (t.pinned?ICON.pin:ICON.chat)+"<span class='grow'>"+highlight(t.title,q)+"</span></button>"+rowActions(t)+"</div>";
    if(m.snippet)html+="<div class='snippet'>"+highlight(m.snippet,q)+"</div>";
  });
  if(!shown)html+="<div style='padding:6px 8px;font-size:13px;color:var(--muted)'>"+(q?"Tidak ada hasil untuk pencarian ini.":"Belum ada percakapan di space ini.")+"</div>";
  html+="</div></div>";
  sb.innerHTML=html;
  /* wire */
  var search=$("#sb-search");
  search.addEventListener("input",function(){
    searchQuery=search.value;var pos=search.selectionStart;renderSidebar();
    var s2=$("#sb-search");s2.focus();s2.setSelectionRange(pos,pos);
    if(state.prefs.view==="riwayat")renderView();
  });
  $("#sb-new").onclick=function(){newThread();};
  $("#sb-add-space").onclick=function(){
    promptModal("Space baru","Nama space","","Buat space",function(name){
      var s={id:uid("sp"),name:name};state.spaces.push(s);
      state.prefs.activeSpaceId=s.id;save();newThread(s.id);
      toast("Space '"+name+"' dibuat");
    });
  };
  $("#sb-add-group").onclick=function(){
    promptModal("Grup baru","Nama grup","","Buat grup",function(name){
      state.groups.push({id:uid("gr"),spaceId:space.id,name:name});save();render();
      toast("Grup '"+name+"' dibuat");
    });
  };
  sb.querySelectorAll("[data-space]").forEach(function(b){
    b.onclick=function(e){
      if(e.target.closest("[data-space-rename],[data-space-delete]"))return;
      state.prefs.activeSpaceId=b.dataset.space;
      var ts=spaceThreads(b.dataset.space);
      if(ts.length&&!ts.some(function(t){return t.id===state.prefs.activeThreadId;}))
        state.prefs.activeThreadId=ts.slice().sort(function(a,c){return c.updatedAt-a.updatedAt;})[0].id;
      save();render();
    };
  });
  sb.querySelectorAll("[data-space-rename]").forEach(function(b){
    b.onclick=function(e){e.stopPropagation();
      var s=state.spaces.filter(function(x){return x.id===b.dataset.spaceRename;})[0];
      promptModal("Ubah nama space","Nama space",s.name,"Simpan",function(name){s.name=name;lumaActTouch(s,["name"]);save();render();});
    };
  });
  sb.querySelectorAll("[data-space-delete]").forEach(function(b){
    b.onclick=function(e){e.stopPropagation();
      var s=state.spaces.filter(function(x){return x.id===b.dataset.spaceDelete;})[0];
      if(state.spaces.length<=1){toast("Space terakhir tidak bisa dihapus");return;}
      confirmModal("Hapus space '"+s.name+"'?",
        "Thread di dalamnya dipindahkan ke space lain (Tanpa grup). Grup di space ini dihapus.",
        "Hapus space",function(){
          var other=state.spaces.filter(function(x){return x.id!==s.id;})[0];
          state.threads.forEach(function(t){if(t.spaceId===s.id){t.spaceId=other.id;t.groupId=null;}});
          state.groups=state.groups.filter(function(g){return g.spaceId!==s.id;});
          state.spaces=state.spaces.filter(function(x){return x.id!==s.id;});
          if(state.prefs.activeSpaceId===s.id)state.prefs.activeSpaceId=other.id;
          save();render();toast("Space dihapus, thread dipindahkan");
        });
    };
  });
  sb.querySelectorAll("[data-group-rename]").forEach(function(b){
    b.onclick=function(){
      var g=state.groups.filter(function(x){return x.id===b.dataset.groupRename;})[0];
      promptModal("Ubah nama grup","Nama grup",g.name,"Simpan",function(name){g.name=name;lumaActTouch(g,["name"]);save();render();});
    };
  });
  sb.querySelectorAll("[data-group-delete]").forEach(function(b){
    b.onclick=function(){
      var g=state.groups.filter(function(x){return x.id===b.dataset.groupDelete;})[0];
      confirmModal("Hapus grup '"+g.name+"'?",
        "Thread di dalamnya menjadi Tanpa grup, tidak ikut terhapus.",
        "Hapus grup",function(){
          state.threads.forEach(function(t){if(t.groupId===g.id)t.groupId=null;});
          state.groups=state.groups.filter(function(x){return x.id!==g.id;});
          save();render();toast("Grup dihapus");
        });
    };
  });
  sb.querySelectorAll("[data-thread]").forEach(function(b){
    b.onclick=function(e){if(e.target.closest("[data-act]"))return;openThread(b.dataset.thread);};
  });
  wireRowActions(sb);
}
function wireRowActions(root){
  root.querySelectorAll("[data-act]").forEach(function(b){
    b.onclick=function(e){
      e.stopPropagation();
      var t=threadById(b.dataset.id);if(!t)return;
      var act=b.dataset.act;
      if(act==="pin"){t.pinned=!t.pinned;lumaActTouch(t,["pinned"]);save();render();toast(t.pinned?"Percakapan disematkan":"Sematan dilepas");}
      else if(act==="rename"){
        promptModal("Ubah nama percakapan","Judul",t.title,"Simpan",function(name){t.title=name;lumaActTouch(t,["title"]);save();render();});
      }
      else if(act==="delete"){
        confirmModal("Hapus percakapan '"+t.title+"'?",
          "Percakapan ini dihapus permanen dari perangkat ini.",
          "Hapus",function(){
            state.threads=state.threads.filter(function(x){return x.id!==t.id;});
            if(state.prefs.activeThreadId===t.id){
              var ts=spaceThreads(state.prefs.activeSpaceId);
              state.prefs.activeThreadId=ts.length?ts[0].id:null;
            }
            save();render();toast("Percakapan dihapus");
          });
      }
      else if(act==="move"){moveThreadModal(t);}
    };
  });
}
function moveThreadModal(t){
  var spaceOpts=state.spaces.map(function(s){
    return "<option value='"+s.id+"'"+(s.id===t.spaceId?" selected":"")+">"+esc(s.name)+"</option>";
  }).join("");
  openModal("<h3>Pindah percakapan</h3><p>"+esc(t.title)+"</p>"+
    "<label style='font-size:13px;color:var(--muted)'>Space</label><select id='mv-space'>"+spaceOpts+"</select>"+
    "<label style='font-size:13px;color:var(--muted)'>Grup</label><select id='mv-group'></select>"+
    "<label style='font-size:13px;color:var(--muted)'>Atau grup baru</label><input id='mv-newgroup' placeholder='Nama grup baru (opsional)'>"+
    "<div class='row'><button class='btn' id='modal-cancel'>Batal</button>"+
    "<button class='btn primary' id='modal-ok'>Pindahkan</button></div>");
  function fillGroups(){
    var sid=$("#mv-space").value;
    var opts="<option value=''>Tanpa grup</option>"+spaceGroups(sid).map(function(g){
      return "<option value='"+g.id+"'"+(g.id===t.groupId&&sid===t.spaceId?" selected":"")+">"+esc(g.name)+"</option>";
    }).join("");
    $("#mv-group").innerHTML=opts;
  }
  fillGroups();
  $("#mv-space").onchange=fillGroups;
  $("#modal-cancel").onclick=closeModal;
  $("#modal-ok").onclick=function(){
    var sid=$("#mv-space").value;
    var newName=$("#mv-newgroup").value.trim();
    t.spaceId=sid;
    if(newName){
      var g={id:uid("gr"),spaceId:sid,name:newName};
      state.groups.push(g);t.groupId=g.id;
    }else{
      t.groupId=$("#mv-group").value||null;
    }
    state.prefs.activeSpaceId=sid;
    lumaActTouch(t,["spaceId","groupId"]);
    closeModal();save();render();toast("Percakapan dipindahkan");
  };
}
/* ================= topbar + bottom nav ================= */
function renderTopbar(){
  var space=activeSpace();var t=activeThread();
  $("#breadcrumb").innerHTML="<b>Luma</b> / "+esc(space?space.name:"")+" / "+esc(t?t.title:"");
  $("#panggil-btn").classList.toggle("live",call.active);
  var nav=$("#bottom-nav");
  var linkedTaskIds={};
  Object.keys(liveAgents).forEach(function(id){
    var a=liveAgents[id];
    if((a.status==="berjalan"||a.status==="antre")&&a.taskId)
      linkedTaskIds[a.taskId]=1;
  });
  var activeTasks=state.tasks.filter(function(tk){
    return !linkedTaskIds[tk.id]&&tk.steps.some(function(s){
      return s.status==="berjalan"||s.status==="menunggu"||s.status==="antre";});
  }).length+liveAgentList().filter(function(a){
    return a.status==="berjalan"||a.status==="antre";
  }).length;
  var items=[
    ["chat","Chat",ICON.chat,0],
    ["riwayat","Riwayat",ICON.history,0],
    ["tugas","Tugas",ICON.tasks,activeTasks],
    ["pengaturan","Pengaturan",ICON.gear,0]
  ];
  nav.innerHTML=items.map(function(it){
    return "<button data-nav='"+it[0]+"' class='"+(state.prefs.view===it[0]?"active":"")+"'"+(state.prefs.view===it[0]?" aria-current='page'":"")+">"+it[2]+"<span>"+it[1]+"</span>"+
      (it[3]?"<span class='nb-badge'>"+it[3]+"</span>":"")+"</button>";
  }).join("");
  nav.querySelectorAll("[data-nav]").forEach(function(b){
    b.onclick=function(){setView(b.dataset.nav);};
  });
  $("#temp-banner").style.display=(temporaryThread&&state.prefs.activeThreadId===temporaryThread.id)?"block":"none";
}
function render(){
  document.documentElement.dataset.theme=state.prefs.theme;
  renderSidebar();renderTopbar();renderView();
}
/* ================= chat view ================= */
var STARTERS=[
  {cat:"Agenda",txt:"Cek jadwal hari ini",act:"send"},
  {cat:"Surel",txt:"Ringkas email penting",act:"send"},
  {cat:"Komunikasi",txt:"Kirim pesan ke Raka",act:"send"},
  {cat:"Lokasi",txt:"Cari kafe tenang dekat SCBD",act:"send"},
  {cat:"Studio",txt:"Buat dokumen di Studio",act:"studio"},
  {cat:"Suara",txt:"Mulai panggilan suara",act:"call"}
];
var expandedSubtasks={};
function subtasksHtml(msg){
  if(!msg.subtasks||!msg.subtasks.length)return "";
  var h="<div class='subtasks'>";
  msg.subtasks.forEach(function(s){
    var open=!!expandedSubtasks[s.id];
    var agent=s.agentId?liveAgents[s.agentId]:null;
    var status=agent?agent.status:s.status;
    var label=STATUS_LABEL[status]||status;
    if(agent&&(status==="berjalan"||status==="antre"))
      label+=" · "+fmtElapsed(agentElapsedMs(agent));
    if(agent&&status==="antre"&&agent.queuePosition)
      label+=" · posisi "+agent.queuePosition;
    h+="<div class='subtask'><button class='subtask-head' data-subtask='"+s.id+"'>"+
      "<span class='st-ic'>"+statusIcon(status)+"</span>"+
      "<span style='flex:1;min-width:0'>"+esc(s.title)+"</span>"+
      "<span class='st-label'>"+esc(label)+"</span>"+
      (open?ICON.chevD:ICON.chevR)+"</button>";
    if(status==="berjalan")h+="<div class='progress'><i style='width:"+Math.round(s.progress||0)+"%'></i></div>";
    if(open){
      var detail=agent?agentLastLog(agent,8):(s.detail||"Tidak ada detail tambahan.");
      h+="<div class='detail' style='white-space:pre-wrap'>"+esc(detail||"Menunggu log agen…")+"</div>";
      if(agent){
        h+="<div class='agent-actions'>"+
          "<button class='btn' data-agent-open='"+agent.agentId+"'>Lihat di Tugas</button>";
        if(status==="berjalan"||status==="antre")
          h+="<button class='btn' data-agent-stop='"+agent.agentId+"'>Stop agen</button>";
        h+="</div>";
      }else if(s.status==="gagal"){
        h+="<button class='retry-btn' data-retry='"+msg.id+":"+s.id+"'>Coba lagi</button>";
      }
    }
    h+="</div>";
  });
  return h+"</div>";
}
/* Deterministic extractive call summary (no API call): first user
   intent + actions that actually succeeded + last Luma outcome,
   Bahasa Indonesia. Actions come only from recorded successful
   action results (call.actions), never inferred from transcript
   words — "jangan hapus thread ini", a cancelled confirm, or a
   failed action must not read as executed. */
function callSummaryText(turns,actions){
  var clean=function(s,n){s=String(s||"").replace(/\\s+/g," ").trim();
    return s.length>n?s.slice(0,n-1).trim()+"…":s;};
  /* Append a period only when the text does not already end with
     sentence punctuation (avoids "berhenti di situ.." / "…."). */
  var sentence=function(s){return /[.!?…]$/.test(s)?s:s+".";};
  var user=turns.filter(function(t){return t.speaker==="Anda"&&t.text;});
  var luma=turns.filter(function(t){return t.speaker!=="Anda"&&t.text;});
  var acts=[];
  (actions||[]).forEach(function(a){
    var s=clean(a&&a.summary?a.summary:a,90).replace(/[.!?…]+$/,"");
    if(s&&acts.indexOf(s)<0)acts.push(s);
  });
  if(!turns.length)return"Panggilan berakhir tanpa percakapan tercatat.";
  if(!user.length)return sentence("Luma menyapa"+
    (luma.length?": "+clean(luma[0].text,110):""));
  var out=sentence("Anda meminta: "+clean(user[0].text,100));
  if(acts.length)out+=" Aksi selesai: "+acts.join("; ")+".";
  if(luma.length)out+=" "+sentence("Luma: "+clean(luma[luma.length-1].text,120));
  return out;
}
function transcriptCardHtml(msg){
  var tr=msg.transcript;
  var open=!!expandedSubtasks[msg.id];
  var summary=tr.summary||callSummaryText(tr.turns||[]);
  var h="<div class='transcript-card'><button class='tc-head' data-transcript='"+msg.id+
    "' aria-expanded='"+(open?"true":"false")+"'>"+
    ICON.phone+"<span style='font-weight:600'>Panggilan berakhir</span>"+
    "<span class='mono' style='color:var(--muted);font-size:13px'>· "+fmtClock(tr.durationSec)+"</span>"+
    "<span class='badge'>"+(tr.source==="live"?"Langsung":"Simulasi")+"</span>"+
    "<span class='tc-spacer'></span>"+(open?ICON.chevD:ICON.chevR)+"</button>";
  if(!open){
    h+="<div class='tc-summary'>"+esc(summary)+"</div>";
  }
  if(open){
    h+="<div class='tc-summary' style='-webkit-line-clamp:unset'>"+esc(summary)+"</div>";
    tr.turns.forEach(function(turn){
      h+="<div class='tc-turn'><span class='who'>"+esc(turn.speaker)+"</span>"+
        "<span class='at'>"+fmtClock(turn.atSec)+"</span><div>"+esc(turn.text)+"</div></div>";
    });
    h+="<div class='tc-actions' style='display:flex;gap:8px;margin-top:11px;padding-bottom:6px;flex-wrap:wrap'>"+
      "<button class='btn' data-copy-transcript='"+msg.id+"'>Salin transkrip</button>"+
      "<button class='btn' data-open-studio='doc'>Buka Studio</button></div>";
  }
  return h+"</div>";
}
function messageHtml(msg){
  if(msg.transcript){
    return "<div class='msg luma'>"+transcriptCardHtml(msg)+"</div>";
  }
  if(msg.provisional){
    return "<div class='msg "+(msg.role==="user"?"user":"luma")+" provisional'>"+
      (msg.role==="user"
        ?"<div class='bubble'>"+esc(msg.text)+"</div>"
        :"<div class='body'>"+esc(msg.text)+"</div>")+
      "<div class='voice-note'>Suara · sementara…</div></div>";
  }
  if(msg.role==="user"){
    return "<div class='msg user'><div class='bubble'>"+esc(msg.text)+"</div>"+
      (msg.voice?"<div class='voice-note'>Suara</div>":"")+
      "<div class='msg-actions'>"+
      "<button data-msg-act='copy' data-id='"+msg.id+"'>"+ICON.copy+"Salin</button>"+
      "<button data-msg-act='edit' data-id='"+msg.id+"'>"+ICON.edit+"Edit</button></div></div>";
  }
  var h="<div class='msg luma'>"+subtasksHtml(msg);
  if(msg.text)h+="<div class='body'>"+esc(msg.text)+"</div>";
  if(msg.searchHits&&msg.searchHits.length){
    h+="<div class='search-hits'>"+msg.searchHits.map(function(hit){
      return "<button class='search-hit' data-search-hit='"+esc(hit.kind)+":"+
        esc(hit.id)+(hit.mode?":"+esc(hit.mode):"")+"'>"+ICON.search+"<span><span class='ttl'>"+esc(hit.title)+
        "</span>"+(hit.snippet?"<span class='meta'>"+esc(hit.snippet)+"</span>":"")+
        "</span></button>";
    }).join("")+"</div>";
  }
  if(msg.studioRef){
    var item=studioItem(msg.studioRef.mode,msg.studioRef.itemId);
    if(item)h+="<button class='studio-card' data-open-studio-item='"+msg.studioRef.mode+":"+msg.studioRef.itemId+"'>"+
      ICON.layers+"<span><span class='kind'>Studio · "+msg.studioRef.mode+"</span><br><span class='ttl'>"+esc(item.title)+"</span></span>"+
      "<span style='flex:1'></span>"+ICON.chevR+"</button>";
  }
  h+="<div class='msg-actions'>"+
    "<button data-msg-act='copy' data-id='"+msg.id+"'>"+ICON.copy+"Salin</button>"+
    "<button data-msg-act='regen' data-id='"+msg.id+"'>"+ICON.refresh+"Buat ulang</button>"+
    "<button data-msg-act='speak' data-id='"+msg.id+"'>"+ICON.volume+"<span>"+(speakingMsgId===msg.id?"Berhenti":"Bacakan")+"</span></button>"+
    "<button data-open-studio='doc'>"+ICON.layers+"Studio</button></div></div>";
  return h;
}
function renderChat(view){
  var t=activeThread();
  if(!t){
    view.innerHTML="<div class='column'><div class='empty-hero'><div class='logo'>L</div>"+
      "<h1>Halo, saya Luma</h1><p>Mulai percakapan baru untuk dibantu.</p></div>"+
      "<div style='text-align:center'><button class='btn primary' id='empty-new'>Percakapan baru</button></div></div>";
    $("#empty-new").onclick=function(){newThread();};
    return;
  }
  var h="<div class='column'>";
  if(!t.messages.length){
    h+="<div class='empty-hero'><div class='logo'>L</div><h1>Halo, saya Luma</h1>"+
      "<p>Asisten suara &amp; chat Anda. Ketik pesan, atau ketuk Panggil untuk bicara.</p></div>"+
      "<div class='starter-grid'>"+STARTERS.map(function(s,i){
        if(s.act==="call"&&call.active)return ""; /* no duplicate call entry while call active */
        return "<button class='starter' data-starter='"+i+"'><div class='cat'>"+s.cat+"</div><div class='txt'>"+esc(s.txt)+"</div></button>";
      }).join("")+"</div>";
  }else{
    h+=t.messages.map(messageHtml).join("");
  }
  h+="</div>";
  view.innerHTML=h;
  view.querySelectorAll("[data-starter]").forEach(function(b){
    b.onclick=function(){
      var s=STARTERS[Number(b.dataset.starter)];
      if(s.act==="call")startCall();
      else if(s.act==="studio"){openStudio("doc");toast("Studio dibuka");}
      else sendUserMessage(s.txt);
    };
  });
  view.querySelectorAll("[data-subtask]").forEach(function(b){
    b.onclick=function(){expandedSubtasks[b.dataset.subtask]=!expandedSubtasks[b.dataset.subtask];renderView();};
  });
  view.querySelectorAll("[data-transcript]").forEach(function(b){
    b.onclick=function(){
      var id=b.dataset.transcript;
      expandedSubtasks[id]=!expandedSubtasks[id];renderView();
      if(expandedSubtasks[id])setTimeout(function(){
        var card=document.querySelector("[data-transcript='"+id+"']");
        var wrap=card&&card.closest(".transcript-card");
        if(wrap&&wrap.scrollIntoView)
          wrap.scrollIntoView({block:"nearest",behavior:"smooth"});
      },30);
    };
  });
  view.querySelectorAll("[data-retry]").forEach(function(b){
    b.onclick=function(){
      var parts=b.dataset.retry.split(":");
      retrySubtask(parts[0],parts[1]);
    };
  });
  view.querySelectorAll("[data-agent-open]").forEach(function(b){
    b.onclick=function(){openAgentDetail(b.dataset.agentOpen);};
  });
  view.querySelectorAll("[data-agent-stop]").forEach(function(b){
    b.onclick=function(){stopLiveAgent(b.dataset.agentStop);};
  });
  view.querySelectorAll("[data-msg-act]").forEach(function(b){
    b.onclick=function(){messageAction(b.dataset.msgAct,b.dataset.id);};
  });
  view.querySelectorAll("[data-copy-transcript]").forEach(function(b){
    b.onclick=function(){
      var m=findMessage(b.dataset.copyTranscript);
      if(m&&m.transcript)copyText(m.transcript.turns.map(function(x){
        return x.speaker+" ("+fmtClock(x.atSec)+"): "+x.text;
      }).join("\\n"),"Transkrip disalin");
    };
  });
  view.querySelectorAll("[data-search-hit]").forEach(function(b){
    b.onclick=function(){
      var p=b.dataset.searchHit.split(":");
      if(p[0]==="thread")executeWorkspaceAction(
        {action:"open_thread",actor:"user",params:{threadId:p[1]}});
      else if(p[0]==="task"){selectedTaskId=p[1];selectedStepId=null;
        taskFilter="semua";setView("tugas");}
      else if(p[0]==="studio"){
        var mode=p[2];
        if(!mode){ /* hits saved before mode was recorded: infer type */
          mode=studioItem("slides",p[1])?"slides":
            (studioItem("visual",p[1])?"visual":"doc");
        }
        openStudio(mode,p[1]);
      }
    };
  });
  view.querySelectorAll("[data-open-studio]").forEach(function(b){
    b.onclick=function(){openStudio(b.dataset.openStudio);};
  });
  view.querySelectorAll("[data-open-studio-item]").forEach(function(b){
    b.onclick=function(){
      var p=b.dataset.openStudioItem.split(":");
      openStudio(p[0],p[1]);
    };
  });
}
function messageInThread(thread,id){
  return thread&&id?thread.messages.find(function(m){return m.id===id;})||null:null;
}
function findMessage(id){return messageInThread(activeThread(),id);}
/* ================= riwayat view ================= */
var collapsedGroups={};
function recencyLabel(ts){
  var now=new Date();var d=new Date(ts);
  var startToday=new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime();
  if(ts>=startToday)return "Hari ini";
  if(ts>=startToday-86400000)return "Kemarin";
  if(ts>=startToday-7*86400000)return "7 hari sebelumnya";
  return "Lebih lama";
}
function threadRowHtml(t,q){
  var m=q?threadMatches(t,q):{hit:true};
  if(!m.hit)return "";
  var last=t.messages[t.messages.length-1];
  var meta=recencyLabel(t.updatedAt)+" · "+t.messages.length+" pesan";
  return "<div class='thread-row'><button class='thread-main' data-thread='"+t.id+"'>"+
    (t.pinned?ICON.pin:ICON.chat)+
    "<span class='grow'><span class='ttl'>"+highlight(t.title,q)+"</span>"+
    "<span class='meta'>"+meta+(m.snippet?" · "+highlight(m.snippet,q):"")+"</span></span></button>"+
    rowActions(t)+"</div>";
}
function renderRiwayat(view){
  var space=activeSpace();
  var q=searchQuery.trim();
  var threads=spaceThreads(space.id).slice().sort(function(a,b){
    if(a.pinned!==b.pinned)return a.pinned?-1:1;
    return b.updatedAt-a.updatedAt;
  });
  var h="<div class='column'><h1 style='font-size:22px;margin-bottom:4px'>Riwayat</h1>"+
    "<p style='color:var(--muted);font-size:14px;margin-bottom:16px'>Space "+esc(space.name)+" · dikelompokkan menurut grup Anda.</p>"+
    "<div class='search-box' style='margin-bottom:16px'>"+ICON.search+
    "<input id='rw-search' placeholder='Cari judul atau isi percakapan...' value='"+esc(searchQuery)+"'></div>";
  var pinned=threads.filter(function(t){return t.pinned;});
  if(pinned.length&&!q){
    h+="<div class='group-card'><div class='group-head'>"+ICON.pin+"Disematkan<span class='count'>"+pinned.length+" thread</span></div>"+
      pinned.map(function(t){return threadRowHtml(t,q);}).join("")+"</div>";
  }
  var groups=spaceGroups(space.id);
  groups.forEach(function(g){
    var ts=threads.filter(function(t){return t.groupId===g.id;});
    var rows=ts.map(function(t){return threadRowHtml(t,q);}).join("");
    if(q&&!rows)return;
    var collapsed=!!collapsedGroups[g.id]&&!q;
    h+="<div class='group-card'><button class='group-head' data-group-toggle='"+g.id+"'>"+ICON.folder+esc(g.name)+
      "<span class='count'>"+ts.length+" thread</span><span style='flex:1'></span>"+
      (collapsed?ICON.chevR:ICON.chevD)+"</button>"+
      (collapsed?"":(rows||"<div style='padding:12px 15px;color:var(--muted);font-size:13.5px;border-top:1px solid var(--border)'>Belum ada thread di grup ini.</div>"))+"</div>";
  });
  var ungrouped=threads.filter(function(t){return !t.groupId;});
  var urows=ungrouped.map(function(t){return threadRowHtml(t,q);}).join("");
  if(!q||urows){
    var uCollapsed=!!collapsedGroups["__none"]&&!q;
    h+="<div class='group-card'><button class='group-head' data-group-toggle='__none'>"+ICON.chat+"Tanpa grup"+
      "<span class='count'>"+ungrouped.length+" thread</span><span style='flex:1'></span>"+
      (uCollapsed?ICON.chevR:ICON.chevD)+"</button>"+
      (uCollapsed?"":(urows||"<div style='padding:12px 15px;color:var(--muted);font-size:13.5px;border-top:1px solid var(--border)'>Tidak ada thread tanpa grup.</div>"))+"</div>";
  }
  if(q&&!threads.some(function(t){return threadMatches(t,q).hit;}))
    h+="<p style='color:var(--muted)'>Tidak ada hasil untuk '"+esc(q)+"'.</p>";
  h+="</div>";
  view.innerHTML=h;
  var search=$("#rw-search");
  search.addEventListener("input",function(){
    searchQuery=search.value;var pos=search.selectionStart;renderView();renderSidebar();
    var s2=$("#rw-search");if(s2){s2.focus();s2.setSelectionRange(pos,pos);}
  });
  view.querySelectorAll("[data-group-toggle]").forEach(function(b){
    b.onclick=function(){collapsedGroups[b.dataset.groupToggle]=!collapsedGroups[b.dataset.groupToggle];renderView();};
  });
  view.querySelectorAll("[data-thread]").forEach(function(b){
    b.onclick=function(e){if(e.target.closest("[data-act]"))return;openThread(b.dataset.thread);};
  });
  wireRowActions(view);
}
/* ================= tugas view ================= */
var taskFilter="semua";
var selectedTaskId=null;
var selectedStepId=null;
function taskStatus(t){
  if(t.steps.some(function(s){return s.status==="berjalan";}))return "berjalan";
  if(t.steps.some(function(s){return s.status==="antre";}))return "antre";
  if(t.steps.some(function(s){return s.status==="gagal";}))return "gagal";
  if(t.steps.length&&t.steps.every(function(s){return s.status==="selesai";}))return "selesai";
  if(t.steps.some(function(s){return s.status==="dihentikan";}))return "dihentikan";
  return "menunggu";
}
var expandedAgents={};
function agentListHtml(){
  var agents=liveAgentList();
  var running=agents.filter(function(a){return a.status==="berjalan";}).length;
  var queued=agents.filter(function(a){return a.status==="antre";}).length;
  var h="<div class='agent-list'><h2 style='font-size:17px;margin-bottom:4px'>Agen langsung</h2>"+
    "<p style='color:var(--muted);font-size:13.5px;margin-bottom:12px'>"+
    running+" berjalan · "+queued+" antre · agen berjalan paralel, hasil muncul di thread asal.</p>";
  if(!agents.length)
    h+="<p style='color:var(--muted);font-size:14px'>Belum ada agen. Minta Luma mengerjakan tugas lewat chat atau suara.</p>";
  agents.forEach(function(a){
    var open=!!expandedAgents[a.agentId];
    var live=a.status==="berjalan"||a.status==="antre";
    h+="<div class='agent-item' id='agent-"+a.agentId+"'>"+
      "<button class='subtask-head' data-agent-toggle='"+a.agentId+"'>"+
      "<span class='st-ic'>"+statusIcon(a.status)+"</span>"+
      "<span style='flex:1;min-width:0'><span class='ttl'>"+esc(a.task)+"</span></span>"+
      "<span class='st-label'>"+esc(STATUS_LABEL[a.status]||a.status)+
      (live?" · <span data-agent-elapsed='"+a.agentId+"'>"+
        fmtElapsed(agentElapsedMs(a))+"</span>":"")+
      (a.status==="antre"&&a.queuePosition?" · posisi "+a.queuePosition:"")+
      "</span>"+(open?ICON.chevD:ICON.chevR)+"</button>"+
      "<div class='meta'><span>Agen "+esc(a.agentId)+"</span>"+
      (a.source?"<span>via "+esc(a.source)+"</span>":"")+
      (a.threadTitle?"<span>thread: "+esc(a.threadTitle)+"</span>":"")+"</div>";
    var last=agentLastLog(a,open?200:3);
    if(last)h+="<div class='agent-log'>"+esc(last)+"</div>";
    if(open){
      if(a.brief)h+="<div class='preview-box'><div style='font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;margin-bottom:5px'>Brief tugas</div><div style='font-size:14px;white-space:pre-wrap'>"+esc(a.brief)+"</div></div>";
      if(a.result)h+="<div class='preview-box'><div style='font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;margin-bottom:5px'>Hasil</div><div style='font-size:14px;white-space:pre-wrap'>"+esc(a.result)+"</div></div>";
      if(a.error)h+="<div class='preview-box'><div style='font-size:14px'>Catatan: "+esc(a.error)+"</div></div>";
      if(a.files&&a.files.length)h+="<div class='meta' style='margin-top:8px'>File hasil: "+esc(a.files.map(function(f){return f.name;}).join(", "))+"</div>";
    }
    h+="<div class='agent-actions'>";
    if(live)h+="<button class='btn' data-agent-stop='"+a.agentId+"'>Stop agen</button>";
    if(a.threadId)h+="<button class='btn' data-agent-thread='"+a.agentId+"'>Buka thread</button>";
    h+="</div></div>";
  });
  return h+"</div>";
}
function renderTugas(view){
  var filters=["semua","antre","menunggu","berjalan","selesai","gagal","dihentikan"];
  var counts={semua:state.tasks.length};
  filters.slice(1).forEach(function(f){
    counts[f]=state.tasks.filter(function(t){return taskStatus(t)===f;}).length;
  });
  var list=state.tasks.filter(function(t){return taskFilter==="semua"||taskStatus(t)===taskFilter;})
    .slice().sort(function(a,b){
      var rank={berjalan:0,antre:1,gagal:2,menunggu:3,dihentikan:4,selesai:5};
      return rank[taskStatus(a)]-rank[taskStatus(b)]||b.createdAt-a.createdAt;
    });
  if(!list.some(function(t){return t.id===selectedTaskId;}))
    selectedTaskId=list.length?list[0].id:null;
  var sel=state.tasks.filter(function(t){return t.id===selectedTaskId;})[0]||null;
  if(sel&&!sel.steps.some(function(s){return s.id===selectedStepId;}))
    selectedStepId=sel.steps.length?sel.steps[0].id:null;
  var h="<div style='max-width:1060px;margin:0 auto;padding:18px 16px 0'>"+
    "<h1 style='font-size:22px;margin-bottom:4px'>Tugas</h1>"+
    agentListHtml()+"</div>"+
    "<div id='tugas-layout' style='padding-top:0'><div>"+
    "<p style='color:var(--muted);font-size:14px;margin-bottom:14px'>"+state.tasks.length+" tugas · "+
    counts.berjalan+" berjalan · "+counts.antre+" antre · "+counts.gagal+" gagal</p>"+
    "<div class='chips'>"+filters.map(function(f){
      return "<button class='chip"+(taskFilter===f?" active":"")+"' data-filter='"+f+"'>"+
        (f==="semua"?"Semua":STATUS_LABEL[f])+" <span class='count'>"+counts[f]+"</span></button>";
    }).join("")+"</div>";
  if(!list.length)h+="<p style='color:var(--muted);font-size:14px'>Tidak ada tugas dengan status ini.</p>";
  list.forEach(function(t){
    var done=t.steps.filter(function(s){return s.status==="selesai";}).length;
    h+="<button class='task-item"+(t.id===selectedTaskId?" selected":"")+"' data-task='"+t.id+"'>"+
      "<div class='ttl'>"+esc(t.title)+"</div>"+
      "<div class='meta'><span class='st-ic'>"+statusIcon(taskStatus(t))+"</span>"+
      STATUS_LABEL[taskStatus(t)]+" · "+done+"/"+t.steps.length+" langkah selesai</div></button>";
  });
  h+="</div><div id='task-detail'>";
  if(!sel){
    h+="<p style='color:var(--muted)'>Pilih tugas untuk melihat detail langkahnya.</p>";
  }else{
    h+="<div style='display:flex;align-items:center;gap:10px;flex-wrap:wrap'>"+
      "<span class='badge'>"+STATUS_LABEL[taskStatus(sel)]+"</span>"+
      "<h2 style='font-size:19px;flex:1;min-width:0'>"+esc(sel.title)+"</h2></div>"+
      "<p style='color:var(--muted);font-size:13.5px;margin:6px 0 12px'>Dibuat "+fmtTime(sel.createdAt)+" · "+
      sel.steps.length+" langkah</p>";
    sel.steps.forEach(function(s){
      var open=s.id===selectedStepId;
      h+="<div class='step-row'><button class='step-head"+(open?" selected":"")+"' data-step='"+s.id+"'>"+
        "<span class='st-ic'>"+statusIcon(s.status)+"</span>"+
        "<span style='flex:1;min-width:0'>"+esc(s.title)+"</span>"+
        "<span class='st-label'>"+STATUS_LABEL[s.status]+"</span>"+
        (open?ICON.chevD:ICON.chevR)+"</button>";
      if(s.status==="berjalan")h+="<div class='progress' style='margin-left:34px'><i style='width:"+Math.round(s.progress||0)+"%'></i></div>";
      if(open){
        h+="<div class='step-detail'><div>"+esc(s.detail||"Tidak ada detail tambahan.")+"</div>"+
          "<div class='log'>status: "+STATUS_LABEL[s.status]+
          (s.status==="berjalan"?" · progres "+Math.round(s.progress||0)+"%":"")+"</div>"+
          "<div class='preview-box'><div style='font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;margin-bottom:5px'>Pratinjau hasil</div>"+
          "<div style='font-size:14px'>"+esc(s.preview||s.detail||"Hasil akan muncul di sini setelah langkah selesai.")+"</div>"+
          "<button class='btn' style='margin-top:10px' data-copy-step='"+s.id+"'>Salin</button></div>";
        if(s.status==="gagal")h+="<button class='retry-btn' style='margin-left:0' data-retry-task='"+sel.id+":"+s.id+"'>Coba lagi</button>";
        if(s.status==="berjalan"||s.status==="menunggu"||s.status==="antre")
          h+="<button class='retry-btn' style='margin-left:8px' data-cancel-task='"+sel.id+"'>Batalkan tugas</button>";
        h+="</div>";
      }
      h+="</div>";
    });
  }
  h+="</div></div>";
  view.innerHTML=h;
  view.querySelectorAll("[data-agent-toggle]").forEach(function(b){
    b.onclick=function(){
      expandedAgents[b.dataset.agentToggle]=!expandedAgents[b.dataset.agentToggle];
      renderView();
    };
  });
  view.querySelectorAll("[data-agent-stop]").forEach(function(b){
    b.onclick=function(){stopLiveAgent(b.dataset.agentStop);};
  });
  view.querySelectorAll("[data-agent-thread]").forEach(function(b){
    b.onclick=function(){
      var a=liveAgents[b.dataset.agentThread];
      if(a&&a.threadId)openThread(a.threadId);
    };
  });
  view.querySelectorAll("[data-filter]").forEach(function(b){
    b.onclick=function(){taskFilter=b.dataset.filter;renderView();};
  });
  view.querySelectorAll("[data-task]").forEach(function(b){
    b.onclick=function(){selectedTaskId=b.dataset.task;selectedStepId=null;renderView();};
  });
  view.querySelectorAll("[data-step]").forEach(function(b){
    b.onclick=function(){selectedStepId=b.dataset.step;renderView();};
  });
  view.querySelectorAll("[data-copy-step]").forEach(function(b){
    b.onclick=function(){
      var s=sel.steps.filter(function(x){return x.id===b.dataset.copyStep;})[0];
      if(s)copyText(s.preview||s.detail||s.title,"Pratinjau disalin");
    };
  });
  view.querySelectorAll("[data-retry-task]").forEach(function(b){
    b.onclick=function(){
      var p=b.dataset.retryTask.split(":");
      retryTaskStep(p[0],p[1]);
    };
  });
  view.querySelectorAll("[data-cancel-task]").forEach(function(b){
    b.onclick=function(){
      var t=state.tasks.filter(function(x){return x.id===b.dataset.cancelTask;})[0];
      if(!t)return;
      t.steps.forEach(function(s){
        if(s.status==="berjalan"||s.status==="menunggu")s.status="dihentikan";
      });
      save();render();toast("Tugas dibatalkan");
    };
  });
}
/* ================= pengaturan view ================= */
function renderPengaturan(view){
  var h="<div class='column'><h1 style='font-size:22px;margin-bottom:16px'>Pengaturan</h1>"+
    "<div class='settings-row'><div><div style='font-weight:600'>Tema</div>"+
    "<div class='desc'>Gelap hitam/abu (bawaan) atau terang. Tanpa aksen hijau.</div></div>"+
    "<button class='btn' id='set-theme'>"+(state.prefs.theme==="dark"?ICON.sun+" Terang":ICON.moon+" Gelap")+"</button></div>"+
    "<div class='settings-row'><div><div style='font-weight:600'>Sidebar desktop</div>"+
    "<div class='desc'>Diperluas 268px, rail mini 56px, atau disembunyikan. Ctrl+B untuk berganti.</div></div>"+
    "<select id='set-sidebar'>"+
    ["expanded","mini","hidden"].map(function(v){
      var label={expanded:"Diperluas",mini:"Rail mini",hidden:"Disembunyikan"}[v];
      return "<option value='"+v+"'"+(state.prefs.sidebar===v?" selected":"")+">"+label+"</option>";
    }).join("")+"</select></div>"+
    "<div class='settings-row'><div><div style='font-weight:600'>Suara Luma</div>"+
    "<div class='desc'>Panggilan suara langsung lewat relay di server ini (wss). Bila mikrofon ditolak atau relay tidak terjangkau, Luma otomatis memakai mode Simulasi.</div></div>"+
    "<span class='badge'>Relay same-origin</span></div>"+
    "<div class='settings-row'><div><div style='font-weight:600'>Data demo</div>"+
    "<div class='desc'>Spaces, grup, thread, tugas, dan Studio tersimpan lokal di peramban ini (luma_state_v1).</div></div>"+
    "<button class='btn' id='set-reset'>Atur ulang</button></div>"+
    "</div>";
  view.innerHTML=h;
  $("#set-theme").onclick=function(){
    state.prefs.theme=state.prefs.theme==="dark"?"light":"dark";save();render();
  };
  $("#set-sidebar").onchange=function(e){
    state.prefs.sidebar=e.target.value;save();render();
  };
  $("#set-reset").onclick=function(){
    confirmModal("Atur ulang data demo?","Semua perubahan lokal dihapus dan data contoh awal dipulihkan.","Atur ulang",function(){
      state=seedState();temporaryThread=null;save();render();toast("Data demo dipulihkan");
    });
  };
}
function renderView(){
  var view=$("#view");
  var v=state.prefs.view;
  $("#composer-wrap").style.display=(v==="chat")?"block":"none";
  if(v==="riwayat")renderRiwayat(view);
  else if(v==="tugas")renderTugas(view);
  else if(v==="pengaturan")renderPengaturan(view);
  else renderChat(view);
  renderTopbar();
}
/* ================= simulated agent ================= */
var generating=null; /* latest simulated job, for composer Stop */
var generatingJobs={}; /* msgId -> job; parallel replies/agents */
function finishGenerating(msgId){
  var job=generatingJobs[msgId];
  if(job){job.done=true;delete generatingJobs[msgId];}
  if(generating&&generating.msgId===msgId){
    var ids=Object.keys(generatingJobs);
    generating=ids.length?generatingJobs[ids[ids.length-1]]:null;
  }
  updateComposerButtons();
}
function agentPlan(prompt){
  var p=prompt.toLowerCase();
  function st(title,detail,preview){return{id:uid("st"),title:title,status:"menunggu",detail:detail,progress:0,preview:preview||detail};}
  if(/jadwal|agenda|kalender/.test(p))return{
    steps:[st("Membaca kalender hari ini","Memeriksa acara dan pengingat hari ini.","3 acara ditemukan."),
           st("Menyusun ringkasan jadwal","Mengurutkan acara berdasarkan waktu.","Standup 10:00, makan siang 12:30, demo 15:00."),
           st("Mencari celah waktu kosong","Mencari celah terpanjang di antara acara.","Celah 13:30–15:00.")],
    reply:"Berikut jadwal Anda hari ini:\\n• 10:00 Standup Produk\\n• 12:30 Makan siang dengan Raka\\n• 15:00 Persiapan demo\\n\\nAda waktu kosong pukul 13:30–15:00. Mau saya blokir untuk fokus?"};
  if(/email|surel/.test(p))return{
    steps:[st("Membaca kotak masuk","Memindai email yang belum dibaca.","12 email belum dibaca."),
           st("Memilah yang penting","Menandai email dari pengirim prioritas.","3 email penting."),
           st("Menyusun ringkasan","Merangkum isi dan tenggatnya.","Ringkasan siap.")],
    reply:"Ada 3 email penting: persetujuan anggaran dari keuangan, undangan review desain Kamis, dan pengingat tenggat laporan mingguan besok pukul 17:00."};
  if(/kafe|kopi|scbd/.test(p))return{
    steps:[st("Mencari kafe di sekitar SCBD","Memetakan kafe dalam radius 1 km.","14 tempat ditemukan."),
           st("Memfilter yang tenang untuk kerja","Menilai kebisingan, Wi-Fi, dan colokan.","3 pilihan terbaik.")],
    reply:"Tiga pilihan kafe tenang dekat SCBD: Kopi Senja (paling sepi di jam kerja), Ruang Baca Café, dan Titik Temu Coffee. Semuanya punya Wi-Fi cepat dan colokan."};
  if(/pesan|kirim|raka/.test(p))return{
    steps:[st("Menyiapkan draf pesan","Menulis draf berdasarkan konteks terakhir.","Draf siap ditinjau."),
           st("Menunggu konfirmasi Anda","Pesan tidak dikirim sebelum Anda menyetujui.","Menunggu persetujuan.")],
    reply:"Draf pesan untuk Raka sudah siap: “Halo Raka, jadi makan siang pukul 12:30?” Ketik “kirim” bila ingin saya kirimkan (mode demo, tidak benar-benar terkirim)."};
  if(/dokumen|proposal|laporan|tulis/.test(p))return{
    steps:[st("Menyusun kerangka dokumen","Menentukan bagian dan alur isi.","Kerangka 4 bagian."),
           st("Menulis draf isi","Mengisi setiap bagian dengan draf awal.","Draf selesai."),
           st("Membuat dokumen Studio","Menyimpan draf ke Studio untuk ditinjau.","Dokumen tersedia di Studio.")],
    reply:"Dokumen sudah saya siapkan di Studio. Buka tombol Studio pada jawaban ini untuk meninjau, mengedit, dan memberi anotasi.",
    studioRef:{mode:"doc",itemId:"doc-agenda"}};
  return{
    steps:[st("Memahami permintaan","Menganalisis maksud dan konteks percakapan.","Permintaan dipahami."),
           st("Mengumpulkan informasi","Mencari data yang relevan.","Informasi terkumpul."),
           st("Menyusun jawaban","Merangkai jawaban akhir untuk Anda.","Jawaban siap.")],
    reply:"Baik, saya bantu. Ini jawaban demo untuk: “"+prompt+"”. Pada versi terhubung, langkah-langkah di atas dijalankan agen sungguhan dan hasilnya muncul di sini."};
}
function runSubtasks(msg,task,controller,onDone){
  var timers=[];
  var idx=0;
  var job={msgId:msg.id,timers:timers,taskId:task?task.id:null,
    controller:controller,stopped:false,done:false};
  function next(){
    if(job.stopped)return;
    if(idx>=msg.subtasks.length){onDone(job);return;}
    var s=msg.subtasks[idx];
    s.status="berjalan";s.progress=8;
    if(task){var ts=task.steps[idx];if(ts){ts.status="berjalan";ts.progress=8;}}
    save();renderView();renderTopbar();
    var tick=setInterval(function(){
      s.progress=Math.min(92,(s.progress||0)+18+Math.random()*14);
      if(task&&task.steps[idx])task.steps[idx].progress=s.progress;
      renderView();
    },260);
    timers.push(tick);
    var done=setTimeout(function(){
      clearInterval(tick);
      s.status="selesai";s.progress=100;
      if(task&&task.steps[idx]){task.steps[idx].status="selesai";task.steps[idx].progress=100;}
      idx++;save();renderView();renderTopbar();next();
    },850+Math.random()*550);
    timers.push(done);
  }
  generatingJobs[msg.id]=job;
  generating=job;
  updateComposerButtons();
  next();
}
function stopGenerating(){
  if(!generating)return;
  var job=generating;
  job.stopped=true;
  job.controller.abort();
  if(job.actionRequestId)cancelConfirmAction(job.actionRequestId);
  job.timers.forEach(function(t){clearTimeout(t);clearInterval(t);});
  var msg=null;
  state.threads.forEach(function(t){
    t.messages.forEach(function(m){if(m.id===job.msgId)msg=m;});
  });
  if(temporaryThread)temporaryThread.messages.forEach(function(m){
    if(m.id===job.msgId)msg=m;
  });
  if(msg){
    msg.subtasks.forEach(function(s){
      if(s.status==="berjalan"||s.status==="menunggu"||s.status==="antre")
        s.status="dihentikan";
    });
    if(!msg.text||job.actionRequestId)msg.text="Jawaban dihentikan.";
  }
  var task=state.tasks.filter(function(x){return x.id===job.taskId;})[0];
  if(task)task.steps.forEach(function(s){
    if(s.status==="berjalan"||s.status==="menunggu"||s.status==="antre")
      s.status="dihentikan";
  });
  finishGenerating(job.msgId);
  save();render();updateComposerButtons();
  toast("Jawaban Luma dihentikan");
}
function replyWithPlan(thread,prompt){
  var plan=agentPlan(prompt);
  var msg={id:uid("m"),role:"luma",text:"",ts:Date.now(),
    subtasks:plan.steps.map(function(s){return{id:s.id,title:s.title,status:s.status,detail:s.detail,progress:0};})};
  if(plan.studioRef)msg.studioRef=plan.studioRef;
  thread.messages.push(msg);
  thread.updatedAt=Date.now();
  var task=null;
  if(thread!==temporaryThread){
    task={id:uid("task"),title:prompt.length>56?prompt.slice(0,56)+"…":prompt,createdAt:Date.now(),
      steps:plan.steps.map(function(s){return{id:uid("st"),title:s.title,status:"menunggu",detail:s.detail,progress:0,preview:s.preview};})};
    state.tasks.unshift(task);
  }
  save();render();scrollChatBottom();
  /* Brain (GLM via 9Router, server-side) answers for real; the
     keyword plan is only a fallback if the brain is unreachable. */
  var history=thread.messages
    .filter(function(m){return (m.role==="user"||m.role==="luma")&&m.text;})
    .slice(-12)
    .map(function(m){return{role:m.role==="user"?"user":"assistant",
      content:m.text.replace(/(?:\\x60\\x60\\x60|~~~|~~)luma-action[\\s\\S]*?(?:\\x60\\x60\\x60|~~~|~~)/g,"").trim()};})
    .filter(function(m){return m.content;});
  var brainDone=false,brainText=null;
  var controller=new AbortController();
  var brainPromise=fetch("/api/chat",{method:"POST",signal:controller.signal,
    headers:{"content-type":"application/json"},
    body:JSON.stringify({messages:history})})
    .then(function(r){if(!r.ok)throw new Error("brain "+r.status);return r.json();})
    .then(function(d){brainText=d.text;})
    .catch(function(){brainText=null;})
    .then(function(){brainDone=true;});
  var threadId=thread.id;
  runSubtasks(msg,task,controller,function(job){
    var finish=function(){
      /* Stop can win after the timers finish but before the brain settles. */
      if(job.stopped)return;
      thread=threadById(threadId);
      msg=messageInThread(thread,job.msgId);
      if(!msg){finishGenerating(job.msgId);return;}
      task=state.tasks.find(function(t){return t.id===job.taskId;})||null;
      var text=brainText||(plan.reply+"\\n\\n(Brain belum terhubung — jawaban simulasi.)");
      /* Brain actions: luma-action block (full Step 3 set via the
         shared executor; destructive shows the confirm card). */
      var am=text.match(/(?:\\x60\\x60\\x60|~~~|~~)luma-action\\s*(\\{[\\s\\S]*?\\})\\s*(?:\\x60\\x60\\x60|~~~|~~)/)||text.match(/luma-action\\s*(\\{[\\s\\S]*?\\})\\s*$/);
      if(am){
        text=text.replace(am[0],"").trim();
        var act=null;
        try{act=JSON.parse(am[1]);}catch(e){act=null;}
        if(act&&act.action==="spawn_agent"){
          spawnAgent(thread,msg,task,act,text);
          return;
        }
        if(act&&act.action){
          act.actor="glm";
          if(!act.params||typeof act.params!=="object"){
            act.params={};
            Object.keys(act).forEach(function(k){
              if(["action","requestId","actor","baseRevision"].indexOf(k)<0)
                act.params[k]=act[k];
            });
          }
          /* Brain prose becomes the new thread's first message. */
          if(act.action==="create_thread"&&!act.params.firstMessage&&text)
            act.params.firstMessage=text;
          if((act.action==="rename_thread"||act.action==="pin_thread"||
              act.action==="unpin_thread"||act.action==="delete_thread"||
              act.action==="move_thread")&&
             !act.params.threadId&&!act.params.threadName)
            act.params.threadId=threadId;
          msg.text=text||"Baik, saya jalankan.";
          save();render();scrollChatBottom();
          job.actionRequestId=act.requestId=act.requestId||uid("req");
          executeWorkspaceAction(act).then(function(result){
            if(job.stopped)return;
            msg=messageInThread(threadById(threadId),job.msgId);
            if(!msg){finishGenerating(job.msgId);return;}
            if(act.action==="create_thread"&&result.ok){
              msg.text=result.summary;
            }else if(result.summary&&
                     msg.text.indexOf(result.summary)<0){
              msg.text=(msg.text?msg.text+"\\n\\n":"")+
                (result.ok?"✓ ":"")+result.summary;
            }
            if(act.action==="search_workspace"&&result.data&&result.data.hits)
              msg.searchHits=result.data.hits;
            finishGenerating(msg.id);save();render();updateComposerButtons();
            scrollChatBottom();
          });
          return;
        }
      }
      msg.text=text;
      finishGenerating(msg.id);save();render();updateComposerButtons();scrollChatBottom();
    };
    if(brainDone)finish();else brainPromise.then(finish);
  });
}
function handleCommand(thread,text){
  var trimmed=text.trim();
  var ct=trimmed.match(/^buat thread baru(?:\s*:\s*(.+))?$/i);
  if(ct){
    var nt=newThread();
    if(ct[1])nt.title=ct[1].trim().slice(0,80);
    nt.messages.push({id:uid("m"),role:"luma",ts:Date.now(),
      text:"Thread '"+nt.title+"' dibuat. Mau bahas apa di sini?"});
    nt.updatedAt=Date.now();save();render();scrollChatBottom();
    toast("Thread '"+nt.title+"' dibuat");
    return true;
  }
  var rn=trimmed.match(/^ganti nama thread\s*:\s*(.+)$/i);
  if(rn){
    thread.title=rn[1].trim().slice(0,80);lumaActTouch(thread,["title"]);
    thread.updatedAt=Date.now();
    thread.messages.push({id:uid("m"),role:"luma",ts:Date.now(),
      text:"Nama thread diubah jadi '"+thread.title+"'."});
    save();render();scrollChatBottom();
    return true;
  }
  var balas=trimmed.match(/^balas thread\s+(.+?)\s+dengan pesan\s*:\s*(.+)$/i);
  if(balas){
    executeWorkspaceAction({action:"reply_thread",actor:"user",
      params:{threadName:balas[1].trim(),text:balas[2].trim()}})
      .then(function(result){
      thread.messages.push({id:uid("m"),role:"luma",ts:Date.now(),
        text:result.summary||"Pesan terkirim."});
      thread.updatedAt=Date.now();save();render();scrollChatBottom();
    });
    return true;
  }
  var del=trimmed.match(/^hapus thread\\s+(.+)$/i);
  if(del){
    executeWorkspaceAction({action:"delete_thread",actor:"user",
      params:{threadName:del[1].trim()}}).then(function(result){
      thread.messages.push({id:uid("m"),role:"luma",ts:Date.now(),
        text:result.summary||"Permintaan hapus diproses."});
      thread.updatedAt=Date.now();save();render();scrollChatBottom();
    });
    return true;
  }
  var pin=trimmed.match(/^(pin|sematkan|unpin|lepas pin) thread\\s+(.+)$/i);
  if(pin){
    var unpin=/unpin|lepas/i.test(pin[1]);
    executeWorkspaceAction({action:unpin?"unpin_thread":"pin_thread",
      actor:"user",params:{threadName:pin[2].trim()}}).then(function(result){
      thread.messages.push({id:uid("m"),role:"luma",ts:Date.now(),
        text:result.summary||"Selesai."});
      thread.updatedAt=Date.now();save();render();scrollChatBottom();
    });
    return true;
  }
  var m=trimmed.match(/^buat tugas\s*:\s*(.+)$/i);
  if(m){
    var title=m[1].trim();
    var task={id:uid("task"),title:title,createdAt:Date.now(),steps:[
      {id:uid("st"),title:"Siapkan bahan",status:"menunggu",detail:"Mengumpulkan bahan untuk '"+title+"'.",progress:0,preview:"Bahan terkumpul."},
      {id:uid("st"),title:"Kerjakan tugas",status:"menunggu",detail:"Menjalankan tugas utama.",progress:0,preview:"Tugas selesai dikerjakan."},
      {id:uid("st"),title:"Periksa hasil",status:"menunggu",detail:"Memeriksa hasil akhir.",progress:0,preview:"Hasil terverifikasi."}]};
    state.tasks.unshift(task);
    thread.messages.push({id:uid("m"),role:"luma",ts:Date.now(),
      text:"Siap, tugas '"+title+"' sudah saya tambahkan. Lihat progresnya di tab Tugas."});
    thread.updatedAt=Date.now();save();render();scrollChatBottom();
    return true;
  }
  if(/^ringkas thread ini\.?$/i.test(trimmed)){
    var msgs=thread.messages;
    var userCount=msgs.filter(function(x){return x.role==="user";}).length;
    var subTotal=0,subDone=0;
    msgs.forEach(function(x){(x.subtasks||[]).forEach(function(s){subTotal++;if(s.status==="selesai")subDone++;});});
    var cards=msgs.filter(function(x){return x.transcript;}).length;
    var summary=msgs.length===0
      ?"Belum ada pesan pada percakapan ini untuk diringkas."
      :"Ringkasan thread ini: total "+msgs.length+" entri ("+userCount+" pesan Anda, "+
       subDone+"/"+subTotal+" subtugas selesai"+(cards?", "+cards+" kartu transkrip panggilan":"")+
       "). Topik terakhir: "+(msgs[msgs.length-1].text||"transkrip panggilan").slice(0,90);
    thread.messages.push({id:uid("m"),role:"luma",ts:Date.now(),text:summary});
    thread.updatedAt=Date.now();save();render();scrollChatBottom();
    return true;
  }
  var cari=trimmed.match(/^(?:cari|search)(?: thread)?\\s+(.+)$/i);
  if(cari){
    executeWorkspaceAction({action:"search_workspace",actor:"user",
      params:{query:cari[1].trim()}}).then(function(result){
      thread.messages.push({id:uid("m"),role:"luma",ts:Date.now(),
        text:result.summary||"Pencarian selesai.",
        searchHits:(result.data&&result.data.hits)||[]});
      thread.updatedAt=Date.now();save();render();scrollChatBottom();
    });
    return true;
  }
  var navThread=trimmed.match(/^buka thread\\s+(.+)$/i);
  if(navThread){
    executeWorkspaceAction({action:"open_thread",actor:"user",
      params:{threadName:navThread[1].trim()}},{toast:true});
    return true;
  }
  var navSpace=trimmed.match(/^buka space\\s+(.+)$/i);
  if(navSpace){
    executeWorkspaceAction({action:"open_space",actor:"user",
      params:{spaceName:navSpace[1].trim()}},{toast:true});
    return true;
  }
  var navGroup=trimmed.match(/^buka grup\\s+(.+)$/i);
  if(navGroup){
    executeWorkspaceAction({action:"open_group",actor:"user",
      params:{groupName:navGroup[1].trim()}},{toast:true});
    return true;
  }
  var navView=trimmed.match(/^buka (chat|riwayat|tugas|pengaturan|studio)\\.?$/i);
  if(navView){
    executeWorkspaceAction({action:"open_view",actor:"user",
      params:{view:navView[1].toLowerCase()}},{toast:true});
    return true;
  }
  if(/^buka studio\.?$/i.test(trimmed)){
    openStudio("doc");
    thread.messages.push({id:uid("m"),role:"luma",ts:Date.now(),
      text:"Studio dibuka. Anda bisa beralih antara Dokumen, Slide, dan Visual di panel kanan."});
    thread.updatedAt=Date.now();save();render();scrollChatBottom();
    return true;
  }
  return false;
}
function sendUserMessage(text){
  text=(text||"").trim();
  if(!text)return;
  var thread=activeThread();
  if(!thread)thread=newThread();
  if(state.prefs.view!=="chat")state.prefs.view="chat";
  thread.messages.push({id:uid("m"),role:"user",text:text,ts:Date.now()});
  if(thread.title==="Percakapan baru"||thread.title==="Chat sementara")
    thread.title=text.length>42?text.slice(0,42)+"…":text;
  thread.updatedAt=Date.now();
  save();render();scrollChatBottom();
  if(handleCommand(thread,text))return;
  if(call.active){
    /* typing during a call: acknowledge, call keeps running */
    setTimeout(function(){
      thread.messages.push({id:uid("m"),role:"luma",ts:Date.now(),
        text:"Pesan chat Anda saya terima, panggilan tetap berjalan. Saya lanjutkan setelah kita selesai bicara, atau ketik perintah seperti “Buat tugas: …”."});
      thread.updatedAt=Date.now();save();render();scrollChatBottom();
    },450);
    return;
  }
  replyWithPlan(thread,text);
}
function retrySubtask(msgId,subtaskId){
  var msg=findMessage(msgId);if(!msg)return;
  var s=msg.subtasks.filter(function(x){return x.id===subtaskId;})[0];if(!s)return;
  s.status="berjalan";s.progress=10;save();renderView();
  var tick=setInterval(function(){
    s.progress=Math.min(92,(s.progress||0)+22);renderView();
  },280);
  setTimeout(function(){
    clearInterval(tick);s.status="selesai";s.progress=100;
    s.detail="Berhasil pada percobaan ulang.";
    save();renderView();toast("Subtugas dicoba lagi — selesai");
  },1300);
}
function retryTaskStep(taskId,stepId){
  var task=state.tasks.filter(function(t){return t.id===taskId;})[0];if(!task)return;
  var s=task.steps.filter(function(x){return x.id===stepId;})[0];if(!s)return;
  s.status="berjalan";s.progress=10;save();renderView();renderTopbar();
  var tick=setInterval(function(){
    s.progress=Math.min(92,(s.progress||0)+22);renderView();
  },280);
  setTimeout(function(){
    clearInterval(tick);s.status="selesai";s.progress=100;
    s.detail="Berhasil pada percobaan ulang.";
    save();renderView();renderTopbar();toast("Langkah dicoba lagi — selesai");
  },1300);
}
/* ================= message actions + Bacakan ================= */
var speakingMsgId=null;
function messageAction(act,id){
  var msg=findMessage(id);if(!msg)return;
  if(act==="copy")copyText(msg.text||"","Pesan disalin");
  else if(act==="edit"){
    var input=$("#composer-input");
    input.value=msg.text;autoGrow(input);updateComposerButtons();input.focus();
    $("#edit-banner").style.display="flex";
    toast("Mengedit pesan — Enter untuk mengirim ulang");
  }
  else if(act==="regen"){
    var thread=activeThread();
    var idx=thread.messages.indexOf(msg);
    var prevUser=null;
    for(var i=idx-1;i>=0;i--)if(thread.messages[i].role==="user"){prevUser=thread.messages[i];break;}
    if(!prevUser){toast("Tidak ada pesan untuk dibuat ulang");return;}
    thread.messages.splice(idx,1);
    save();render();
    replyWithPlan(thread,prevUser.text);
  }
  else if(act==="speak"){toggleSpeak(msg);}
}
function toggleSpeak(msg){
  if(!("speechSynthesis" in window)){toast("Bacakan tidak tersedia di peramban ini");return;}
  if(speakingMsgId===msg.id){
    window.speechSynthesis.cancel();speakingMsgId=null;renderView();return;
  }
  window.speechSynthesis.cancel();
  var utter=new SpeechSynthesisUtterance(msg.text||"");
  utter.lang="id-ID";
  var voices=window.speechSynthesis.getVoices()||[];
  var idVoice=voices.filter(function(v){return (v.lang||"").toLowerCase().indexOf("id")===0;})[0];
  if(idVoice)utter.voice=idVoice;
  speakingMsgId=msg.id;
  utter.onend=utter.onerror=function(){
    if(speakingMsgId===msg.id){speakingMsgId=null;renderView();}
  };
  window.speechSynthesis.speak(utter);
  renderView();
}
/* ================= composer ================= */
function autoGrow(ta){
  ta.style.height="auto";
  ta.style.height=Math.min(160,ta.scrollHeight)+"px";
}
function updateComposerButtons(){
  var hasText=$("#composer-input").value.trim().length>0;
  $("#stop-btn").style.display=generating?"flex":"none";
  $("#send-btn").style.display=generating&&!hasText?"none":"flex";
  $("#send-btn").disabled=!hasText;
}
function wireComposer(){
  var input=$("#composer-input");
  $("#plus-btn").innerHTML=ICON.plus;
  $("#mic-btn").innerHTML=ICON.mic;
  $("#send-btn").innerHTML=ICON.send;
  $("#stop-btn").innerHTML=ICON.stop;
  input.addEventListener("input",function(){autoGrow(input);updateComposerButtons();});
  input.addEventListener("keydown",function(e){
    if(e.key==="Enter"&&!e.shiftKey){
      e.preventDefault();
      var text=input.value;
      if(!text.trim())return;
      input.value="";autoGrow(input);updateComposerButtons();
      $("#edit-banner").style.display="none";
      sendUserMessage(text);
    }else if(e.key==="ArrowUp"&&input.value===""){
      var t=activeThread();if(!t)return;
      var users=t.messages.filter(function(m){return m.role==="user";});
      if(users.length){
        e.preventDefault();
        input.value=users[users.length-1].text;
        autoGrow(input);updateComposerButtons();
        $("#edit-banner").style.display="flex";
        toast("Mengedit pesan terakhir");
      }
    }
    /* Shift+Enter: default newline in textarea value */
  });
  $("#send-btn").onclick=function(){
    var text=input.value;
    if(!text.trim())return;
    input.value="";autoGrow(input);updateComposerButtons();
    $("#edit-banner").style.display="none";
    sendUserMessage(text);
  };
  $("#stop-btn").onclick=stopGenerating;
  $("#edit-cancel").onclick=function(){
    input.value="";autoGrow(input);updateComposerButtons();
    $("#edit-banner").style.display="none";
  };
  /* plus menu */
  var menu=$("#plus-menu");
  function renderPlusMenu(){
    var isTemp=!!(temporaryThread&&state.prefs.activeThreadId===temporaryThread.id);
    menu.innerHTML=
      "<button data-plus='attach'>"+ICON.file+"Lampirkan berkas (demo)</button>"+
      "<button data-plus='temp'>"+ICON.clock+"Chat sementara"+(isTemp?"<span class='check'>✓</span>":"")+"</button>"+
      "<button data-plus='studio'>"+ICON.layers+"Buka Studio</button>"+
      "<button data-plus='task'>"+ICON.tasks+"Buat tugas: contoh</button>";
    menu.querySelectorAll("[data-plus]").forEach(function(b){
      b.onclick=function(){
        menu.classList.remove("open");$("#plus-btn").setAttribute("aria-expanded","false");
        var act=b.dataset.plus;
        if(act==="attach")toast("Lampiran masih demo — berkas tidak diunggah");
        else if(act==="temp"){
          if(isTemp){temporaryThread=null;var ts=spaceThreads(state.prefs.activeSpaceId);
            state.prefs.activeThreadId=ts.length?ts[0].id:null;save();render();}
          else newThread(state.prefs.activeSpaceId,null,true);
          renderTopbar();
        }
        else if(act==="studio")openStudio("doc");
        else if(act==="task")sendUserMessage("Buat tugas: Review desain mobile");
      };
    });
  }
  $("#plus-btn").onclick=function(e){
    e.stopPropagation();
    renderPlusMenu();
    menu.classList.toggle("open");
    this.setAttribute("aria-expanded",menu.classList.contains("open")?"true":"false");
  };
  document.addEventListener("click",function(e){
    if(!menu.contains(e.target)){menu.classList.remove("open");$("#plus-btn").setAttribute("aria-expanded","false");}
  });
  /* dictation */
  $("#mic-btn").onclick=function(){
    var SR=window.SpeechRecognition||window.webkitSpeechRecognition;
    if(!SR){toast("Dikte suara tidak tersedia di peramban ini");return;}
    try{
      var rec=new SR();
      rec.lang="id-ID";rec.interimResults=false;
      rec.onresult=function(ev){
        var text=ev.results[0][0].transcript;
        input.value=(input.value?input.value+" ":"")+text;
        autoGrow(input);updateComposerButtons();input.focus();
      };
      rec.onerror=function(){toast("Dikte suara gagal — periksa izin mikrofon");};
      rec.start();
      toast("Mendengarkan… silakan bicara");
    }catch(e){toast("Dikte suara tidak tersedia di peramban ini");}
  };
}
/* ================= studio drawer ================= */
var studioState={open:false,mode:"doc",itemId:null,slideIdx:0,exportOpen:false};
function studioItems(mode){
  return mode==="doc"?state.studio.docs:(mode==="slides"?state.studio.decks:state.studio.visuals);
}
function studioItem(mode,id){
  return studioItems(mode).filter(function(x){return x.id===id;})[0]||null;
}
function openStudio(mode,itemId){
  studioState.open=true;
  studioState.mode=mode||studioState.mode||"doc";
  var items=studioItems(studioState.mode);
  studioState.itemId=itemId&&studioItem(studioState.mode,itemId)?itemId:(items[0]?items[0].id:null);
  studioState.slideIdx=0;studioState.exportOpen=false;
  renderStudio();
}
function closeStudio(){studioState.open=false;renderStudio();}
function annotationsHtml(item){
  var h="<div class='field'><label>Anotasi</label>";
  (item.annotations||[]).forEach(function(a){
    h+="<div class='annotation"+(a.done?" done":"")+"'>"+
      "<button class='icon-btn' data-ann-toggle='"+a.id+"' title='Tandai selesai' aria-label='Tandai selesai'>"+(a.done?ICON.check:ICON.clock)+"</button>"+
      "<span class='txt' style='flex:1'>"+esc(a.text)+"</span>"+
      "<button class='icon-btn' data-ann-delete='"+a.id+"' title='Hapus anotasi' aria-label='Hapus anotasi'>"+ICON.trash+"</button></div>";
  });
  h+="<div style='display:flex;gap:8px'><input id='ann-input' placeholder='Tambah anotasi...' style='flex:1'>"+
    "<button class='btn' id='ann-add'>Tambah</button></div></div>";
  return h;
}
function exportStubHtml(formats){
  var h="<div class='export-stub'><b style='color:var(--text)'>Ekspor masih stub prototipe.</b> "+
    "Tombol format di bawah belum membuat atau mengunduh berkas apa pun.";
  if(studioState.exportOpen){
    h+="<div style='display:flex;gap:8px;margin-top:11px;flex-wrap:wrap'>"+formats.map(function(f){
      return "<button class='btn' data-export='"+f+"'>"+ICON.download+" "+f+"</button>";
    }).join("")+"</div>";
  }
  return h+"</div>";
}
function renderStudio(){
  var root=$("#studio");
  root.classList.toggle("open",studioState.open);
  if(!studioState.open){root.innerHTML="";return;}
  var mode=studioState.mode;
  var items=studioItems(mode);
  var item=studioItem(mode,studioState.itemId)||items[0]||null;
  if(item)studioState.itemId=item.id;
  var h="<div class='st-head'><span class='display' style='font-weight:700;font-size:16px'>Studio</span>"+
    "<div class='mode-switch'>"+
    [["doc","Dokumen"],["slides","Slide"],["visual","Visual"]].map(function(m){
      return "<button data-mode='"+m[0]+"' class='"+(mode===m[0]?"active":"")+"'>"+m[1]+"</button>";
    }).join("")+"</div><span style='flex:1'></span>"+
    "<button class='icon-btn' id='studio-close' aria-label='Tutup Studio'>"+ICON.x+"</button></div>";
  h+="<div id='studio-body'>";
  h+="<div class='field'><label>"+(mode==="doc"?"Dokumen":mode==="slides"?"Presentasi":"Visual")+"</label>"+
    items.map(function(it){
      return "<button class='studio-item"+(item&&it.id===item.id?" selected":"")+"' data-item='"+it.id+"'>"+
        "<b>"+esc(it.title)+"</b><div style='font-size:12.5px;color:var(--muted)'>"+
        (it.annotations?it.annotations.filter(function(a){return !a.done;}).length+" anotasi terbuka":"")+"</div></button>";
    }).join("")+"</div>";
  if(item){
    h+="<div class='field'><label>Judul</label><input id='st-title' value='"+esc(item.title)+"'></div>";
    if(mode==="doc"){
      item.sections.forEach(function(sec,i){
        h+="<div class='field'><label>Bagian "+(i+1)+"</label>"+
          "<input data-sec-heading='"+i+"' value='"+esc(sec.heading)+"' style='margin-bottom:7px'>"+
          "<textarea data-sec-body='"+i+"' rows='3'>"+esc(sec.body)+"</textarea></div>";
      });
      h+="<button class='btn' id='st-add-section'>"+ICON.plus+" Tambah bagian</button> ";
      h+="<button class='btn' id='st-copy'>"+ICON.copy+" Salin isi</button>";
      h+=annotationsHtml(item);
      h+="<div style='margin-top:6px'><button class='btn' id='st-export-toggle'>Ekspor</button></div>";
      h+=exportStubHtml(["PDF","DOCX","Markdown"]);
    }else if(mode==="slides"){
      var idx=Math.min(studioState.slideIdx,item.slides.length-1);
      studioState.slideIdx=Math.max(0,idx);
      var slide=item.slides[studioState.slideIdx];
      h+="<div class='visual-box' style='aspect-ratio:16/9;flex-direction:column;gap:8px'>"+
        "<div style='font-size:19px'>"+esc(slide.title)+"</div>"+
        "<div style='font-weight:400;font-size:14px;color:var(--muted);white-space:pre-wrap'>"+esc(slide.body)+"</div></div>";
      h+="<div class='slide-nav'><button class='btn' id='slide-prev' aria-label='Slide sebelumnya'>"+ICON.chevL+"</button>"+
        "<div class='slide-dots'>"+item.slides.map(function(s,i){
          return "<button data-slide='"+i+"' class='"+(i===studioState.slideIdx?"active":"")+"' aria-label='Slide "+(i+1)+"'"+(i===studioState.slideIdx?" aria-current='true'":"")+"></button>";
        }).join("")+"</div>"+
        "<span style='font-size:13px;color:var(--muted)'>"+(studioState.slideIdx+1)+" / "+item.slides.length+"</span>"+
        "<button class='btn' id='slide-next' aria-label='Slide berikutnya'>"+ICON.chevR+"</button></div>";
      h+="<div class='field'><label>Judul slide</label><input id='slide-title' value='"+esc(slide.title)+"'></div>";
      h+="<div class='field'><label>Isi slide</label><textarea id='slide-body' rows='3'>"+esc(slide.body)+"</textarea></div>";
      h+="<div class='field'><label>Catatan pembicara</label><textarea id='slide-notes' rows='2'>"+esc(slide.notes||"")+"</textarea></div>";
      h+="<button class='btn' id='st-copy-slide'>"+ICON.copy+" Salin slide</button> ";
      h+="<button class='btn' id='st-copy-deck'>"+ICON.copy+" Salin ringkasan deck</button>";
      h+=annotationsHtml(item);
      h+="<div style='margin-top:6px'><button class='btn' id='st-export-toggle'>Ekspor</button></div>";
      h+=exportStubHtml(["PPTX","PDF"]);
    }else{
      var ratio=item.variant==="Square 1:1"?"1/1":(item.variant==="Portrait 3:4"?"3/4":"16/9");
      h+="<div class='visual-box' style='aspect-ratio:"+ratio+";white-space:pre-wrap;font-size:"+
        (item.layout==="Poster"?"19px":"15px")+"'>"+esc(item.body)+"</div>";
      h+="<div class='field'><label>Varian aspek</label><div class='variant-row'>"+
        ["Wide 16:9","Square 1:1","Portrait 3:4"].map(function(v){
          return "<button class='chip"+(item.variant===v?" active":"")+"' data-variant='"+v+"'>"+v+"</button>";
        }).join("")+"</div></div>";
      h+="<div class='field'><label>Tata letak</label><div class='variant-row'>"+
        ["Diagram","Card","Poster"].map(function(v){
          return "<button class='chip"+(item.layout===v?" active":"")+"' data-layout='"+v+"'>"+v+"</button>";
        }).join("")+"</div></div>";
      h+="<div class='field'><label>Isi visual</label><textarea id='vis-body' rows='4'>"+esc(item.body)+"</textarea></div>";
      h+="<button class='btn' id='st-copy-visual'>"+ICON.copy+" Salin spesifikasi / prompt</button>";
      h+=annotationsHtml(item);
      h+="<div style='margin-top:6px'><button class='btn' id='st-export-toggle'>Ekspor</button></div>";
      h+=exportStubHtml(["SVG","PNG"]);
    }
  }
  h+="</div>";
  root.innerHTML=h;
  /* wire */
  $("#studio-close").onclick=closeStudio;
  root.querySelectorAll("[data-mode]").forEach(function(b){
    b.onclick=function(){openStudio(b.dataset.mode);};
  });
  root.querySelectorAll("[data-item]").forEach(function(b){
    b.onclick=function(){studioState.itemId=b.dataset.item;studioState.slideIdx=0;renderStudio();};
  });
  if(!item)return;
  $("#st-title").addEventListener("change",function(e){
    item.title=e.target.value.trim()||item.title;lumaActTouch(item,["title"]);save();renderStudio();renderView();
  });
  root.querySelectorAll("[data-sec-heading]").forEach(function(inp){
    inp.addEventListener("change",function(){item.sections[Number(inp.dataset.secHeading)].heading=inp.value;save();});
  });
  root.querySelectorAll("[data-sec-body]").forEach(function(inp){
    inp.addEventListener("change",function(){item.sections[Number(inp.dataset.secBody)].body=inp.value;save();});
  });
  var addSec=$("#st-add-section");
  if(addSec)addSec.onclick=function(){
    item.sections.push({id:uid("sec"),heading:"Bagian baru",body:"Tulis isi bagian ini."});
    save();renderStudio();
  };
  var copyDoc=$("#st-copy");
  if(copyDoc)copyDoc.onclick=function(){
    copyText(item.title+"\\n\\n"+item.sections.map(function(s){return s.heading+"\\n"+s.body;}).join("\\n\\n"),"Isi dokumen disalin");
  };
  var prev=$("#slide-prev"),next=$("#slide-next");
  if(prev)prev.onclick=function(){studioState.slideIdx=Math.max(0,studioState.slideIdx-1);renderStudio();};
  if(next)next.onclick=function(){studioState.slideIdx=Math.min(item.slides.length-1,studioState.slideIdx+1);renderStudio();};
  root.querySelectorAll("[data-slide]").forEach(function(b){
    b.onclick=function(){studioState.slideIdx=Number(b.dataset.slide);renderStudio();};
  });
  if(mode==="slides"){
    var slide=item.slides[studioState.slideIdx];
    $("#slide-title").addEventListener("change",function(e){slide.title=e.target.value;save();renderStudio();});
    $("#slide-body").addEventListener("change",function(e){slide.body=e.target.value;save();renderStudio();});
    $("#slide-notes").addEventListener("change",function(e){slide.notes=e.target.value;save();});
    $("#st-copy-slide").onclick=function(){
      copyText(slide.title+"\\n"+slide.body+(slide.notes?"\\nCatatan: "+slide.notes:""),"Slide disalin");
    };
    $("#st-copy-deck").onclick=function(){
      copyText(item.title+"\\n"+item.slides.map(function(s,i){return (i+1)+". "+s.title+" — "+s.body;}).join("\\n"),"Ringkasan deck disalin");
    };
  }
  root.querySelectorAll("[data-variant]").forEach(function(b){
    b.onclick=function(){item.variant=b.dataset.variant;save();renderStudio();};
  });
  root.querySelectorAll("[data-layout]").forEach(function(b){
    b.onclick=function(){item.layout=b.dataset.layout;save();renderStudio();};
  });
  var visBody=$("#vis-body");
  if(visBody)visBody.addEventListener("change",function(){item.body=visBody.value;save();renderStudio();});
  var copyVis=$("#st-copy-visual");
  if(copyVis)copyVis.onclick=function(){
    copyText("Visual monokrom (tanpa hijau/teal), varian "+item.variant+", tata letak "+item.layout+": "+item.body,"Spesifikasi visual disalin");
  };
  root.querySelectorAll("[data-ann-toggle]").forEach(function(b){
    b.onclick=function(){
      var a=item.annotations.filter(function(x){return x.id===b.dataset.annToggle;})[0];
      if(a){a.done=!a.done;save();renderStudio();}
    };
  });
  root.querySelectorAll("[data-ann-delete]").forEach(function(b){
    b.onclick=function(){
      item.annotations=item.annotations.filter(function(x){return x.id!==b.dataset.annDelete;});
      save();renderStudio();
    };
  });
  var annAdd=$("#ann-add");
  if(annAdd)annAdd.onclick=function(){
    var v=$("#ann-input").value.trim();if(!v)return;
    item.annotations=item.annotations||[];
    item.annotations.push({id:uid("an"),text:v,done:false});
    save();renderStudio();toast("Anotasi ditambahkan");
  };
  var expToggle=$("#st-export-toggle");
  if(expToggle)expToggle.onclick=function(){studioState.exportOpen=!studioState.exportOpen;renderStudio();};
  root.querySelectorAll("[data-export]").forEach(function(b){
    b.onclick=function(){
      toast("Ekspor masih stub — belum ada berkas ."+b.dataset.export.toLowerCase()+" yang dibuat atau diunduh");
    };
  });
}
/* ================= call system =================
   Protected differentiator: call state lives outside view rendering,
   so switching pages/threads/spaces never ends the call. Views:
   orb (compact Muse-style floating icon, default on start, z-90) /
   float (floating window) / overlay (fullscreen) / split (docked bar).
   Confirm modal z-100 stays above. */
var call={
  active:false,view:"orb",startedAt:0,timerInt:null,waveInt:null,
  source:"simulasi",statusLabel:"Siaga / Simulasi",note:"",
  turns:[], /* {speaker,text,atSec,final} */
  actions:[], /* successful action summaries only, for the call summary */
  ws:null,stream:null,micCtx:null,processor:null,muted:false,
  playCtx:null,playHead:0,sources:[],simTimers:[],connectTimer:null,
  micLevel:0,threadId:null,
  mirrorProv:{}, /* speaker -> msgId provisional bubble in chat */
  mirrorSeenFinals:{} /* turnId -> 1, dedupe replayed final events only */
};
function callElapsed(){return call.active?Math.floor((Date.now()-call.startedAt)/1000):0;}
function relayWsUrl(){
  var proto=location.protocol==="https:"?"wss://":"ws://";
  return proto+location.host+"/ws";
}
function setCallStatus(label,note){
  call.statusLabel=label;call.note=note||"";
  renderCallChrome();
}
function renderCallChrome(){
  var overlay=$("#call-overlay"),orb=$("#orb"),split=$("#split-bar");
  overlay.classList.toggle("open",call.active&&(call.view==="float"||call.view==="overlay"));
  overlay.classList.toggle("full",call.view==="overlay");
  if(call.active&&call.view==="float")applyCallWindow();
  orb.classList.toggle("open",call.active&&call.view==="orb");
  if(call.active&&call.view==="orb")clampOrb();
  split.classList.toggle("open",call.active&&call.view==="split");
  $("#panggil-btn").classList.toggle("live",call.active);
  if(!call.active)return;
  var t=fmtClock(callElapsed());
  $("#call-timer").textContent=t;
  renderOrb();
  $("#call-status").innerHTML="<span class='badge' style='font-size:12.5px;padding:3px 12px'>"+esc(call.statusLabel)+"</span>"+
    (call.note?"<div style='font-size:12.5px;color:var(--muted);margin-top:6px'>"+esc(call.note)+"</div>":"");
  /* split bar */
  var last=call.turns[call.turns.length-1];
  split.innerHTML="<span class='logo' style='width:34px;height:34px;border-radius:50%'>L</span>"+
    "<div class='grow'><div style='font-weight:600;font-size:14px'>Panggilan Luma · <span class='mono'>"+t+"</span> "+
    "<span class='badge'>"+esc(call.statusLabel)+"</span> "+
    "<span id='split-speaking' style='font-size:12.5px;color:var(--muted)'></span></div>"+
    "<div class='last'>"+(last?esc(last.speaker)+": "+esc(last.text)+(last.final?"":" (sementara)"):"Panggilan berjalan di latar belakang · Anda tetap bisa mengetik")+"</div></div>"+
    "<button class='btn' id='split-max'>"+ICON.maximize+" Perbesar</button>"+
    "<button class='btn' id='split-min'>"+ICON.minimize+" Perkecil</button>"+
    "<button class='btn' id='split-end' style='background:var(--danger);border-color:var(--danger);color:#fff;font-weight:600'>"+ICON.phone+" Akhiri</button>";
  $("#split-max").onclick=function(){setCallView("float");};
  $("#split-min").onclick=function(){setCallView("orb");};
  $("#split-end").onclick=endCall;
  renderCallTurns();
  renderCallControls();
}
/* Short labels so status + timer fit the pill without truncation
   ("Mendengarkan… · 00:03" clipped at 148px; pill now 164px). */
function orbStatusText(){
  if(call.muted)return "Mikrofon bisu";
  if(isSpeaking())return "Luma bicara";
  if(call.statusLabel==="Menghubungkan…")return "Menghubungkan";
  if(call.statusLabel==="Koneksi terputus")return "Terputus";
  if(call.statusLabel==="Siaga / Simulasi")return "Simulasi";
  return "Mendengarkan";
}
function renderOrb(){
  var orb=$("#orb");
  orb.classList.toggle("speaking",isSpeaking());
  /* Tiny badge shows the timer; full status lives in aria/title. */
  $("#orb-status").textContent=fmtClock(callElapsed());
  var label="Panggilan Luma melayang · "+orbStatusText()+" · "+fmtClock(callElapsed());
  orb.setAttribute("aria-label",label);orb.title=label;
  $("#orb-end").innerHTML=ICON.phone;
  var mute=$("#orb-mute");
  mute.innerHTML=call.muted?ICON.micOff:ICON.mic;
  mute.classList.toggle("muted",call.muted);
  mute.setAttribute("aria-pressed",call.muted?"true":"false");
  mute.setAttribute("aria-label",call.muted?"Nyalakan mikrofon":"Bisukan mikrofon");
  $("#orb-expand").innerHTML=ICON.maximize;
}
function toggleMute(){
  call.muted=!call.muted;
  if(call.stream)call.stream.getAudioTracks().forEach(function(tr){tr.enabled=!call.muted;});
  renderCallControls();renderOrb();
  toast(call.muted?"Mikrofon dibisukan":"Mikrofon dinyalakan");
}
function renderCallTurns(){
  var box=$("#call-turns");
  box.innerHTML=call.turns.map(function(turn){
    return "<div class='call-turn "+(turn.speaker==="Anda"?"anda":"luma")+(turn.final?"":" interim")+"'>"+
      "<span class='who'>"+esc(turn.speaker)+" · "+fmtClock(turn.atSec)+(turn.final?"":" · sementara")+"</span>"+
      esc(turn.text)+"</div>";
  }).join("");
  box.scrollTop=box.scrollHeight;
}
function renderCallControls(){
  var c=$("#call-controls");
  c.innerHTML=
    "<button class='call-btn' id='call-mute'>"+ICON.mic+(call.muted?"Nyalakan mikrofon":"Bisukan")+"</button>"+
    "<button class='call-btn' id='call-split'>"+ICON.split+"Pisah</button>"+
    "<button class='call-btn' id='call-expand'>"+(call.view==="overlay"?ICON.minimize+"Kecilkan":ICON.maximize+"Perbesar")+"</button>"+
    "<button class='call-btn' id='call-min'>"+ICON.minimize+"Perkecil</button>"+
    "<button class='call-btn end' id='call-end'>"+ICON.phone+"Akhiri panggilan</button>";
  $("#call-mute").onclick=toggleMute;
  $("#call-split").onclick=function(){setCallView("split");};
  $("#call-expand").onclick=function(){setCallView(call.view==="overlay"?"float":"overlay");};
  $("#call-min").onclick=function(){setCallView("orb");};
  $("#call-end").onclick=endCall;
}
function setCallView(v){
  call.view=v;renderCallChrome();
  if(v==="orb")toast("Panggilan berjalan di latar belakang · ketuk ikon untuk kembali");
}
function addCallTurn(speaker,text,atSec,final,turnId){
  var last=call.turns[call.turns.length-1];
  if(last&&last.speaker===speaker&&!last.final&&
     (!turnId||!last.turnId||last.turnId===turnId)){
    last.text=text;last.final=final;last.atSec=atSec;
    if(turnId)last.turnId=turnId;
  }else if(!(final&&turnId&&call.mirrorSeenFinals[turnId])){
    call.turns.push({speaker:speaker,text:text,atSec:atSec,final:final,turnId:turnId});
  }
  mirrorCallTurn(speaker,text,final,turnId);
  renderCallChrome();
}
/* Live voice turns mirror into the call thread chat in realtime:
   interim updates one provisional bubble (never persisted), final
   replaces it and saves. Posting stays in the call thread even if
   the user switches threads mid-call. */
function mirrorCallTurn(speaker,text,final,turnId){
  text=String(text||"").trim();
  if(!text||!call.threadId)return;
  var thread=threadById(call.threadId);
  if(!thread)return;
  var role=speaker==="Anda"?"user":"luma";
  var viewing=state.prefs.view==="chat"&&
    state.prefs.activeThreadId===thread.id;
  function provMsg(){
    var msgId=call.mirrorProv[speaker];
    if(!msgId)return null;
    return thread.messages.filter(function(m){
      return m.id===msgId;})[0]||null;
  }
  if(!final){
    var pm=provMsg();
    if(pm){pm.text=text;}
    else{
      var nm={id:uid("m"),role:role,text:text,ts:Date.now(),
        voice:true,provisional:true};
      thread.messages.push(nm);
      call.mirrorProv[speaker]=nm.id;
    }
    if(viewing){renderView();scrollChatBottom();}
    return;
  }
  /* final: dedupe only a replay of the same turn event (same turnId).
     A separate utterance with identical text is a new turn and must
     mirror again; events without a turnId are never text-deduped. */
  if(turnId&&call.mirrorSeenFinals[turnId])return;
  var fm=provMsg();
  if(fm){
    fm.text=text;delete fm.provisional;fm.ts=Date.now();
  }else{
    thread.messages.push({id:uid("m"),role:role,text:text,
      ts:Date.now(),voice:true});
  }
  delete call.mirrorProv[speaker];
  if(turnId)call.mirrorSeenFinals[turnId]=1;
  thread.updatedAt=Date.now();
  if(thread!==temporaryThread)save();
  render();
  if(viewing)scrollChatBottom();
}
function clearMirrorProvisional(){
  var ids=Object.keys(call.mirrorProv).map(function(k){
    return call.mirrorProv[k];});
  if(!ids.length)return;
  var thread=threadById(call.threadId);
  if(thread)thread.messages=thread.messages.filter(function(m){
    return ids.indexOf(m.id)<0;});
  call.mirrorProv={};
}
/* ----- playback: gapless 24 kHz queue, instant barge-in flush ----- */
function flushPlayback(){
  call.sources.forEach(function(s){try{s.stop();}catch(e){}});
  call.sources=[];call.playHead=0;
  updateSpeaking();
}
function playPcm24k(buf){
  if(!call.playCtx)return;
  if(call.playCtx.state==="suspended")call.playCtx.resume();
  var i16=new Int16Array(buf);
  if(!i16.length)return;
  var audio=call.playCtx.createBuffer(1,i16.length,24000);
  var ch=audio.getChannelData(0);
  for(var i=0;i<i16.length;i++)ch[i]=i16[i]/32768;
  var src=call.playCtx.createBufferSource();
  src.buffer=audio;src.connect(call.playCtx.destination);
  var now=call.playCtx.currentTime;
  if(call.playHead<now+0.04)call.playHead=now+0.04;
  src.start(call.playHead);
  call.playHead+=audio.duration;
  call.sources.push(src);
  src.onended=function(){
    call.sources=call.sources.filter(function(s){return s!==src;});
    updateSpeaking();
  };
  updateSpeaking();
}
function isSpeaking(){
  return !!(call.playCtx&&call.sources.length&&call.playHead>call.playCtx.currentTime);
}
function updateSpeaking(){
  var speaking=isSpeaking();
  $("#call-orb").classList.toggle("speaking",speaking);
  $("#speaking-ind").textContent=speaking?"Luma berbicara":"";
  if(call.active)renderOrb();
  var ss=$("#split-speaking");
  if(ss)ss.textContent=speaking?"· Luma berbicara":"";
}
/* ----- simulated transcription fallback ----- */
var SIM_SCRIPT=[
  [1200,"Luma","Halo Rizky, saya Luma. Ada yang bisa saya bantu hari ini?"],
  [5200,"Anda","Cek jadwal hari ini dong."],
  [9200,"Luma","Hari ini ada standup pukul 10:00, makan siang dengan Raka 12:30, dan persiapan demo 15:00."],
  [14800,"Anda","Tolong buatkan tugas review desain mobile."],
  [18600,"Luma","Siap, tugas review desain mobile sudah saya tambahkan ke daftar tugas Anda."]
];
function startSimulation(reason){
  if(!call.active)return;
  call.source="simulasi";
  setCallStatus("Siaga / Simulasi",reason||"Relay transkripsi belum terhubung — mode simulasi");
  SIM_SCRIPT.forEach(function(step){
    var delay=step[0],speaker=step[1],text=step[2];
    call.simTimers.push(setTimeout(function(){
      if(!call.active)return;
      addCallTurn(speaker,text.slice(0,Math.ceil(text.length/2))+"…",callElapsed(),false);
      call.simTimers.push(setTimeout(function(){
        if(!call.active)return;
        addCallTurn(speaker,text,callElapsed(),true);
        if(/^buat tugas/i.test(text)===false&&speaker==="Anda"){
          var m=text.match(/buatkan tugas (.+?)\.?$/i);
          if(m)handleCommand(activeThread()||newThread(),"Buat tugas: "+m[1]);
        }
      },1400));
    },delay));
  });
}
/* ----- live relay connection ----- */
function floatToPcm16(f32){
  var out=new Int16Array(f32.length);
  for(var i=0;i<f32.length;i++){
    var v=Math.max(-1,Math.min(1,f32[i]));
    out[i]=v<0?v*32768:v*32767;
  }
  return out.buffer;
}
function downsample(f32,fromRate,toRate){
  if(fromRate===toRate)return f32;
  var ratio=fromRate/toRate;
  var len=Math.floor(f32.length/ratio);
  var out=new Float32Array(len);
  for(var i=0;i<len;i++)out[i]=f32[Math.floor(i*ratio)];
  return out;
}
function startMicStreaming(){
  if(!call.stream||!call.micCtx)return;
  call.micCtx.resume();
  var src=call.micCtx.createMediaStreamSource(call.stream);
  call.processor=call.micCtx.createScriptProcessor(4096,1,1);
  call.processor.onaudioprocess=function(e){
    if(!call.ws||call.ws.readyState!==WebSocket.OPEN||call.muted)return;
    var input=e.inputBuffer.getChannelData(0);
    var peak=0;
    for(var i=0;i<input.length;i++)peak=Math.max(peak,Math.abs(input[i]));
    call.micLevel=peak;
    call.ws.send(floatToPcm16(downsample(input,call.micCtx.sampleRate,16000)));
  };
  src.connect(call.processor);
  call.processor.connect(call.micCtx.destination);
}
function connectRelay(){
  var ws;
  try{ws=new WebSocket(relayWsUrl());}
  catch(e){startSimulation("Relay tidak terjangkau — mode simulasi");return;}
  call.ws=ws;
  ws.binaryType="arraybuffer";
  var settled=false;
  call.connectTimer=setTimeout(function(){
    if(!settled&&call.active&&call.source!=="live"){
      settled=true;
      try{ws.close();}catch(e){}
      if(call.ws===ws)call.ws=null;
      startSimulation("Relay tidak merespons — mode simulasi");
    }
  },7000);
  ws.onmessage=function(ev){
    if(!call.active)return;
    if(typeof ev.data!=="string"){playPcm24k(ev.data);return;}
    var m;
    try{m=JSON.parse(ev.data);}catch(e){return;}
    if(m.type==="status"){
      if(m.status==="siaga"){
        ws.send(JSON.stringify({type:"session.start",language:"id-ID",sampleRate:16000,encoding:"pcm16"}));
      }else if(m.status==="terhubung"){
        settled=true;clearTimeout(call.connectTimer);
        call.source="live";
        setCallStatus("Terhubung","Percakapan suara langsung berjalan");
        startMicStreaming();
      }
    }else if(m.type==="transcript"){
      addCallTurn(m.speaker,m.text,typeof m.atSec==="number"?m.atSec:callElapsed(),!!m.final,m.turnId);
      if(m.final&&m.speaker==="Anda"){
        var cmd=m.text.match(/buatkan tugas (.+?)\.?$/i)||m.text.match(/^buat tugas\s*:\s*(.+)$/i);
        if(cmd)handleCommand(activeThread()||newThread(),"Buat tugas: "+cmd[1]);
        else if(/buka studio/i.test(m.text))openStudio("doc");
        else if(/ringkas thread ini/i.test(m.text))handleCommand(activeThread()||newThread(),"Ringkas thread ini");
      }
    }else if(m.type==="interrupted"){
      flushPlayback();
    }else if(m.type==="turn.complete"){
      /* queue drains naturally */
    }else if(m.type==="agent.started"){
      handleVoiceAgentStarted(m);
    }else if(m.type==="agent.done"){
      handleVoiceAgentDone(m);
    }else if(m.type==="action.cancel"){
      cancelConfirmAction(m.requestId);
    }else if(m.type==="action"){
      handleVoiceAction(ws,m.action);
    }else if(m.type==="error"){
      if(call.source!=="live"&&!settled){
        settled=true;clearTimeout(call.connectTimer);
        startSimulation((m.message||"Relay belum siap")+" — mode simulasi");
      }else if(call.source==="live"){
        setCallStatus("Koneksi terputus",m.message||"Koneksi suara terputus");
      }
    }else if(m.type==="session.closed"){
      /* endCall handles UI */
    }
  };
  ws.onerror=function(){
    if(!settled&&call.active&&call.source!=="live"){
      settled=true;clearTimeout(call.connectTimer);
      startSimulation("Relay tidak terjangkau — mode simulasi");
    }
  };
  ws.onclose=function(){
    if(call.ws===ws)call.ws=null;
    if(call.active&&call.source==="live"){
      setCallStatus("Koneksi terputus","Koneksi ke relay terputus — transkrip tetap tersimpan saat panggilan diakhiri");
    }
  };
}
function startCall(){
  if(call.active){setCallView("float");return;}
  /* Create + resume AudioContexts inside the tap gesture so mobile
     browsers don't leave them suspended (silent mic / no playback). */
  try{
    call.playCtx=new (window.AudioContext||window.webkitAudioContext)();
    call.playCtx.resume();
    call.micCtx=new (window.AudioContext||window.webkitAudioContext)();
    call.micCtx.resume();
  }catch(e){call.playCtx=null;call.micCtx=null;}
  call.active=true;call.view="orb";call.startedAt=Date.now();
  call.callId=uid("call");
  call.turns=[];call.actions=[];call.muted=false;call.source="simulasi";call.micLevel=0;
  call.mirrorProv={};call.mirrorSeenFinals={};
  var thread=activeThread()||newThread();
  call.threadId=thread.id;
  setCallStatus("Menghubungkan…","Menghubungkan ke relay suara");
  renderCallChrome();renderView(); /* drop duplicate call starter while active */
  call.timerInt=setInterval(function(){
    $("#call-timer").textContent=fmtClock(callElapsed());
    renderOrb();
    updateSpeaking();
  },500);
  startWaveform();
  if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia){
    startSimulation("Mikrofon tidak tersedia — mode simulasi");
    return;
  }
  navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true}})
    .then(function(stream){
      if(!call.active){stream.getTracks().forEach(function(tr){tr.stop();});return;}
      call.stream=stream;
      connectRelay();
    })
    .catch(function(){
      if(call.active)startSimulation("Izin mikrofon ditolak — mode simulasi");
    });
}
function endCall(){
  if(!call.active)return;
  var duration=callElapsed();
  var finalTurns=call.turns.filter(function(t){return t.final;});
  var source=call.source;
  /* teardown */
  call.active=false;
  clearInterval(call.timerInt);clearInterval(call.waveInt);
  clearTimeout(call.connectTimer);
  call.simTimers.forEach(clearTimeout);call.simTimers=[];
  if(call.ws){
    var ws=call.ws;call.ws=null;
    ws.onclose=null;ws.onerror=null;ws.onmessage=null;
    try{
      if(ws.readyState===WebSocket.OPEN){
        ws.send(JSON.stringify({type:"session.stop"}));
        ws.close();
      }
    }catch(e){}
  }
  if(call.processor){try{call.processor.disconnect();}catch(e){}call.processor=null;}
  if(call.stream){call.stream.getTracks().forEach(function(tr){tr.stop();});call.stream=null;}
  flushPlayback();
  if(call.micCtx){try{call.micCtx.close();}catch(e){}call.micCtx=null;}
  if(call.playCtx){try{call.playCtx.close();}catch(e){}call.playCtx=null;}
  $("#call-overlay").classList.remove("open");
  $("#orb").classList.remove("open");
  $("#split-bar").classList.remove("open");
  $("#panggil-btn").classList.remove("live");
  /* save transcript card (live messages already mirrored in chat;
     card stays as the summary record) */
  clearMirrorProvisional();
  var thread=threadById(call.threadId)||activeThread();
  var already=thread&&call.callId&&thread.messages.some(function(m){
    return m.transcript&&m.transcript.callId===call.callId;});
  if(thread&&finalTurns.length&&!already){
    thread.messages.push({id:uid("m"),role:"luma",text:"",ts:Date.now(),
      transcript:{callId:call.callId,durationSec:duration,source:source,
        summary:callSummaryText(finalTurns,call.actions),
        actions:call.actions.slice(),turns:finalTurns}});
    thread.updatedAt=Date.now();
    if(thread!==temporaryThread)save();
    /* Stay where the user navigated during the call (e.g. a thread
       created by voice) instead of snapping back to the call thread. */
    var stay=activeThread();
    if(!stay||stay.id===thread.id){
      state.prefs.view="chat";
      if(thread.spaceId)state.prefs.activeSpaceId=thread.spaceId;
      state.prefs.activeThreadId=thread.id;
      render();scrollChatBottom();
    }else{
      render();
    }
    toast("Ringkasan panggilan tersimpan di thread ini");
  }else{
    render();
    toast("Panggilan berakhir");
  }
  call.turns=[];
}
/* ----- waveform ----- */
function startWaveform(){
  var canvas=$("#wave");var ctx=canvas.getContext("2d");
  var bars=27;
  clearInterval(call.waveInt);
  call.waveInt=setInterval(function(){
    if(!call.active)return;
    var style=getComputedStyle(document.documentElement);
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle=style.getPropertyValue("--muted")||"#a3a3a3";
    var speaking=isSpeaking();
    for(var i=0;i<bars;i++){
      var base=speaking?0.55:(call.muted?0.06:0.18+call.micLevel*1.4);
      var h=Math.max(3,Math.min(42,(base+Math.random()*0.4)*42));
      var x=i*(canvas.width/bars)+2;
      ctx.beginPath();
      ctx.roundRect(x,(canvas.height-h)/2,5,h,2.5);
      ctx.fill();
    }
  },110);
}
/* ----- floating call window: drag, resize, persist ----- */
var CALL_WIN_KEY="luma_call_window_v1";
function callWinDefault(){
  var w=Math.min(380,window.innerWidth-24);
  var h=Math.min(520,Math.floor(window.innerHeight*0.7));
  return{x:Math.max(8,window.innerWidth-w-18),
    y:Math.max(8,window.innerHeight-h-96),w:w,h:h};
}
function clampCallWin(g){
  g.w=Math.max(280,Math.min(window.innerWidth-16,g.w));
  g.h=Math.max(360,Math.min(window.innerHeight-16,g.h));
  g.x=Math.max(4,Math.min(window.innerWidth-g.w-4,g.x));
  g.y=Math.max(4,Math.min(window.innerHeight-g.h-4,g.y));
  return g;
}
function loadCallWin(){
  try{
    var g=JSON.parse(localStorage.getItem(CALL_WIN_KEY)||"null");
    if(g&&isFinite(g.x)&&isFinite(g.y)&&isFinite(g.w)&&isFinite(g.h))
      return clampCallWin(g);
  }catch(e){}
  return callWinDefault();
}
var callWin=null;
function applyCallWindow(){
  if(!callWin)callWin=loadCallWin();
  clampCallWin(callWin);
  var o=$("#call-overlay");
  o.style.left=callWin.x+"px";o.style.top=callWin.y+"px";
  o.style.width=callWin.w+"px";o.style.height=callWin.h+"px";
  o.style.right="auto";o.style.bottom="auto";
}
function saveCallWin(){
  try{localStorage.setItem(CALL_WIN_KEY,JSON.stringify(callWin));}catch(e){}
}
function wireCallWindow(){
  var head=$("#call-head"),grip=$("#call-resize"),drag=null,rsz=null;
  head.addEventListener("pointerdown",function(e){
    if(call.view!=="float")return;
    if(!callWin)callWin=loadCallWin();
    drag={x:e.clientX,y:e.clientY,gx:callWin.x,gy:callWin.y};
    head.setPointerCapture(e.pointerId);e.preventDefault();
  });
  head.addEventListener("pointermove",function(e){
    if(!drag)return;
    callWin.x=drag.gx+(e.clientX-drag.x);
    callWin.y=drag.gy+(e.clientY-drag.y);
    applyCallWindow();
  });
  head.addEventListener("pointerup",function(){
    if(drag){drag=null;saveCallWin();}
  });
  head.addEventListener("dblclick",function(){
    if(call.view!=="float")return;
    callWin=callWinDefault();applyCallWindow();saveCallWin();
    toast("Jendela panggilan diatur ulang");
  });
  grip.addEventListener("pointerdown",function(e){
    if(call.view!=="float")return;
    if(!callWin)callWin=loadCallWin();
    rsz={x:e.clientX,y:e.clientY,w:callWin.w,h:callWin.h};
    grip.setPointerCapture(e.pointerId);e.preventDefault();e.stopPropagation();
  });
  grip.addEventListener("pointermove",function(e){
    if(!rsz)return;
    callWin.w=rsz.w+(e.clientX-rsz.x);
    callWin.h=rsz.h+(e.clientY-rsz.y);
    applyCallWindow();
  });
  grip.addEventListener("pointerup",function(){
    if(rsz){rsz=null;saveCallWin();}
  });
  window.addEventListener("resize",function(){
    if(call.active&&call.view==="float")applyCallWindow();
  });
}
/* ----- Muse-style floating call icon: drag, persist, rail controls ----- */
var ORB_KEY="luma_call_orb_v1";
/* Pure clamp: keep the orb inside bounds {left,top,right,bottom},
   where bottom is the safe-zone ceiling (above composer/bottom nav
   and above the on-screen keyboard), not just the viewport edge.
   4px side/top margin, 8px above the safe-zone ceiling. When the
   safe zone is shorter than the orb, top wins (least-bad overlap). */
function orbClampPos(x,y,w,h,b){
  var maxX=Math.max(b.left+4,b.right-w-4);
  var maxY=Math.max(b.top+4,b.bottom-h-8);
  return{x:Math.max(b.left+4,Math.min(maxX,x)),
    y:Math.max(b.top+4,Math.min(maxY,y))};
}
function orbSafeBounds(){
  /* Visual viewport shrinks for the mobile keyboard even when the
     layout viewport does not; fall back to innerWidth/Height. */
  var vv=window.visualViewport;
  var left=vv?vv.offsetLeft:0,top=vv?vv.offsetTop:0;
  var right=left+(vv?vv.width:window.innerWidth);
  var bottom=top+(vv?vv.height:window.innerHeight);
  /* Composer + bottom nav are no-cover zones: the orb bottom must
     stay above whichever visible one starts highest. Hidden
     elements (other views) report a zero rect and are skipped. */
  ["#composer-wrap","#bottom-nav"].forEach(function(sel){
    var el=$(sel);if(!el)return;
    var r=el.getBoundingClientRect();
    if(r.width>0&&r.height>0&&r.top>top&&r.top<bottom)
      bottom=Math.min(bottom,r.top);
  });
  return{left:left,top:top,right:right,bottom:bottom};
}
/* The user's preferred orb position, kept apart from the clamped
   display coordinates in orb.style. clampOrb only writes the
   display copy, so when the keyboard closes / viewport grows the
   orb returns to the preferred spot instead of staying lifted. */
var orbPref=null;
function clampOrb(){
  var orb=$("#orb");
  var w=orb.offsetWidth||56,h=orb.offsetHeight||212;
  if(!orbPref){
    var x=parseFloat(orb.style.left);if(!isFinite(x))x=orb.offsetLeft;
    var y=parseFloat(orb.style.top);if(!isFinite(y))y=orb.offsetTop;
    orbPref={x:x,y:y};
  }
  var p=orbClampPos(orbPref.x,orbPref.y,w,h,orbSafeBounds());
  orb.style.left=p.x+"px";orb.style.top=p.y+"px";
  orb.style.right="auto";orb.style.bottom="auto";
}
function placeOrb(){
  var orb=$("#orb"),pos=null;
  try{pos=JSON.parse(localStorage.getItem(ORB_KEY)||"null");}catch(e){}
  if(pos&&isFinite(pos.x)&&isFinite(pos.y)){
    orbPref={x:pos.x,y:pos.y};
  }else{
    /* Default bottom-right of the safe zone; clampOrb lifts the
       display copy above composer/nav (the old innerHeight-270
       overlapped) without moving the preferred spot. */
    orbPref={x:Math.max(4,window.innerWidth-74),
      y:Math.max(4,window.innerHeight-220)};
  }
  orb.style.right="auto";orb.style.bottom="auto";
  /* Persisted positions are re-clamped into the safe zone too, so a
     position saved on a taller viewport never covers the composer. */
  clampOrb();
}
function saveOrbPos(){
  if(!orbPref)return;
  try{localStorage.setItem(ORB_KEY,JSON.stringify({x:orbPref.x,y:orbPref.y}));}catch(e){}
}
function wireOrb(){
  var orb=$("#orb"),drag=null,suppressAvatarClick=0;
  placeOrb();
  /* Rail buttons act directly — end call without expanding. */
  $("#orb-end").onclick=function(){endCall();};
  $("#orb-mute").onclick=function(){toggleMute();};
  $("#orb-expand").onclick=function(){setCallView("float");};
  ["#orb-end","#orb-mute","#orb-expand"].forEach(function(sel){
    $(sel).addEventListener("pointerdown",function(e){e.stopPropagation();});
  });
  /* Tap L avatar expands (keyboard click too; drag suppresses it). */
  $("#orb-avatar").onclick=function(){
    if(Date.now()-suppressAvatarClick<350)return;
    setCallView("float");
  };
  /* Drag the whole combined cluster by any non-button area/avatar. */
  orb.addEventListener("pointerdown",function(e){
    /* Drag from the preferred position, not the clamped display
       copy, so a keyboard-lifted orb does not jump on drag. */
    drag={x:e.clientX,y:e.clientY,
      left:orbPref?orbPref.x:orb.offsetLeft,
      top:orbPref?orbPref.y:orb.offsetTop,
      moved:false,onAvatar:!!e.target.closest("#orb-avatar")};
    orb.setPointerCapture(e.pointerId);
  });
  orb.addEventListener("pointermove",function(e){
    if(!drag)return;
    var dx=e.clientX-drag.x,dy=e.clientY-drag.y;
    if(Math.abs(dx)+Math.abs(dy)>6)drag.moved=true;
    if(drag.moved){
      orbPref={x:drag.left+dx,y:drag.top+dy};
      clampOrb();
    }
  });
  orb.addEventListener("pointerup",function(){
    if(!drag)return;
    if(drag.moved){saveOrbPos();suppressAvatarClick=Date.now();}
    else if(drag.onAvatar)setCallView("float"); /* tap avatar expands */
    drag=null;
  });
  orb.addEventListener("pointercancel",function(){drag=null;});
  /* Re-clamp into the safe zone whenever the visible area or the
     no-cover zones change: window resize, mobile keyboard
     (visualViewport resize/scroll), composer growing with text,
     bottom nav showing/hiding. Only the display copy is clamped;
     orbPref is untouched, so the user's dragged spot returns when
     space allows (keyboard closes); restore re-clamps anyway. */
  var reclamp=function(){
    if(call.active&&call.view==="orb")clampOrb();
  };
  window.addEventListener("resize",reclamp);
  if(window.visualViewport){
    window.visualViewport.addEventListener("resize",reclamp);
    window.visualViewport.addEventListener("scroll",reclamp);
  }
  if(window.ResizeObserver){
    var ro=new ResizeObserver(reclamp);
    ["#composer-wrap","#bottom-nav"].forEach(function(sel){
      var el=$(sel);if(el)ro.observe(el);
    });
  }
}
/* ================= access gate + Pi agent ================= */
function checkAuth(){
  var gate=$("#login-gate"),err=$("#login-err"),title=$("#login-title"),
    desc=$("#login-desc"),pass=$("#login-pass"),btn=$("#login-btn");
  function loginForm(setup){
    gate.classList[setup?"add":"remove"]("setup");
    pass.disabled=!!setup;btn.disabled=!!setup;
    pass.style.display=setup?"none":"";btn.style.display=setup?"none":"";
  }
  function blocked(setup,heading,message,error){
    /* Workspace stays hidden (auth-pending kept) until a valid
       configured/disabled + authed status opens it. */
    document.body.classList.add("auth-pending");
    loginForm(setup);gate.classList.add("show");
    /* Dialog name follows the heading via aria-labelledby, so the
       setup notice is announced as "Luma belum siap", not login. */
    title.textContent=heading;desc.textContent=message;
    err.textContent=error||"";
    /* Move focus into the dialog: setup notice has no form, so the
       heading takes focus; login goes straight to the password. */
    var target=setup?title:pass;
    if(target&&target.focus)target.focus();
  }
  fetch("/api/auth/status").then(function(r){
    if(!r.ok)throw new Error("auth_status_"+r.status);
    return r.json();
  }).then(function(d){
    if(!d||typeof d!=="object"||typeof d.authed!=="boolean"||
       ["configured","disabled","not_configured"].indexOf(d.gate)<0)
      throw new Error("auth_status_schema");
    if(d.gate==="not_configured"){
      /* Fail-closed setup state: no password exists to enter, so
         this is NOT a login prompt and must not open workspace. */
      blocked(true,"Luma belum siap",
        "Kata sandi akses belum diatur di server. Atur "+
        "LUMA_ACCESS_PASSWORD di server, lalu muat ulang halaman.",
        "Luma belum bisa digunakan sampai pengaturan selesai.");
    }else if(d.authed){
      /* configured+authed and disabled+authed are the only opens. */
      loginForm(false);err.textContent="";
      title.textContent="Masuk ke Luma";
      desc.textContent="Aplikasi ini dilindungi kata sandi. "+
        "Masukkan kata sandi untuk melanjutkan.";
      gate.classList.remove("show");
      document.body.classList.remove("auth-pending");
    }else if(d.gate==="configured"){
      blocked(false,"Masuk ke Luma",
        "Aplikasi ini dilindungi kata sandi. Masukkan kata sandi "+
        "untuk melanjutkan.","");
    }else{
      /* disabled+unauthed is contradictory (server reports authed
         when disabled): fail closed instead of opening. */
      blocked(true,"Luma belum siap",
        "Status gerbang akses tidak valid. Periksa pengaturan "+
        "kata sandi di server, lalu muat ulang halaman.",
        "Luma belum bisa digunakan sampai pengaturan selesai.");
    }
  }).catch(function(){
    blocked(false,"Masuk ke Luma",
      "Aplikasi ini dilindungi kata sandi. Masukkan kata sandi "+
      "untuk melanjutkan.",
      "Tidak bisa memeriksa sesi. Coba masuk lagi.");
  });
}
function wireLogin(){
  var btn=$("#login-btn"),pass=$("#login-pass"),err=$("#login-err");
  function submit(){
    err.textContent="";
    fetch("/api/login",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({password:pass.value})})
    .then(function(r){
      if(r.ok){document.body.classList.remove("auth-pending");$("#login-gate").classList.remove("show");pass.value="";toast("Berhasil masuk");}
      else if(r.status===429)err.textContent="Terlalu banyak percobaan. Coba lagi nanti.";
      else err.textContent="Kata sandi salah.";
    }).catch(function(){err.textContent="Tidak bisa terhubung ke server.";});
  }
  btn.onclick=submit;
  pass.addEventListener("keydown",function(e){if(e.key==="Enter")submit();});
}
function workspaceSnapshot(){
  return{
    spaces:state.spaces.map(function(s){return{id:s.id,name:s.name,rev:s.rev||0};}),
    groups:state.groups.map(function(g){return{id:g.id,name:g.name,spaceId:g.spaceId,rev:g.rev||0};}),
    threads:state.threads.map(function(t){return{id:t.id,title:t.title,spaceId:t.spaceId,
      groupId:t.groupId||null,pinned:!!t.pinned,rev:t.rev||0,updatedAt:t.updatedAt,
      messageCount:t.messages.length};}),
    activeTasks:state.tasks.slice(0,10).map(function(t){return{id:t.id,title:t.title,
      rev:t.rev||0,statusSummary:t.steps.map(function(s){return s.status;}).join(",")};}),
    studio:state.studio.docs.map(function(d){return{id:d.id,kind:"doc",title:d.title,rev:d.rev||0};})
      .concat(state.studio.decks.map(function(d){return{id:d.id,kind:"slides",title:d.title,rev:d.rev||0};}))
      .concat(state.studio.visuals.map(function(d){return{id:d.id,kind:"visual",title:d.title,rev:d.rev||0};})),
    activeThreadId:state.prefs.activeThreadId
  };
}
/* ----- Step 3 workspace actions: confirm card + undo toast -----
   Pure executor lives in action-core (embedded above); this wrapper
   owns envelope normalization, the destructive confirm card, the
   non-destructive undo toast, persistence and rendering. Returns a
   Promise of the structured result for brain/Pi/voice callers. */
var confirmQueue=[];
var confirmOpen=false;
function confirmActionCard(title,impact,actorLabel,requestId){
  return new Promise(function(resolve){
    confirmQueue.push({title:title,impact:impact,actorLabel:actorLabel,
      requestId:requestId,resolve:resolve});
    pumpConfirmQueue();
  });
}
var confirmCurrent=null;
function cancelConfirmAction(requestId){
  confirmQueue=confirmQueue.filter(function(job){
    if(job.requestId===requestId){job.resolve(false);return false;}
    return true;});
  if(confirmCurrent&&confirmCurrent.requestId===requestId)
    confirmCurrent.done(false);
}
function pumpConfirmQueue(){
  if(confirmOpen||!confirmQueue.length)return;
  confirmOpen=true;
  var job=confirmQueue.shift();
  confirmCurrent=job;
  var items=(job.impact||[]).map(function(line){
    return "<li>"+esc(line)+"</li>";}).join("");
  openModal("<h3>"+esc(job.title||"Konfirmasi aksi")+"</h3>"+
    "<p>"+esc(job.actorLabel||"Luma")+" meminta aksi yang tidak bisa "+
    "diurungkan. Periksa dampaknya:</p>"+
    "<div class='impact'><ul>"+items+"</ul></div>"+
    "<div class='row'><button class='btn' id='confirm-cancel'>Batal</button>"+
    "<button class='btn danger' id='confirm-ok'>Ya, lanjutkan</button></div>",function(){done(false);});
  function done(value){
    if(confirmCurrent!==job)return;
    confirmCurrent=null;
    closeModal();confirmOpen=false;job.resolve(value);pumpConfirmQueue();
  }
  job.done=done;
  $("#confirm-cancel").onclick=function(){done(false);};
  $("#confirm-ok").onclick=function(){done(true);};
}
function actorLabel(actor){
  return actor==="voice"?"Luma (suara)":actor==="pi"?"Agen Pi":
    actor==="glm"?"Luma":"Luma";
}
function normalizeActionEnvelope(act){
  act=act||{};
  var params=act.params;
  if(!params||typeof params!=="object"){
    params={};
    Object.keys(act).forEach(function(k){
      if(["action","requestId","actor","baseRevision"].indexOf(k)<0)
        params[k]=act[k];
    });
  }
  return{action:act.action,requestId:act.requestId||uid("req"),
    actor:act.actor||"user",params:params,baseRevision:act.baseRevision};
}
/* Temporary Chat is never in persisted state; rename/reply/read on
   it are handled here so voice rename of a temporary call thread
   keeps working without leaking it into the snapshot/ledger state. */
function temporaryThreadAction(act){
  var p=act.params;
  if(!temporaryThread)return null;
  var targetsTemp=p.threadId===temporaryThread.id||
    (!p.threadId&&!p.threadName&&
     state.prefs.activeThreadId===temporaryThread.id);
  if(!targetsTemp)return null;
  var th=temporaryThread;
  if(act.action==="rename_thread"&&p.title){
    th.title=String(p.title).slice(0,80);th.updatedAt=Date.now();
    save();render();
    return{requestId:act.requestId,ok:true,entityId:th.id,
      summary:"Nama thread diubah jadi '"+th.title+"'."};
  }
  if(act.action==="reply_thread"&&p.text){
    th.messages.push({id:uid("m"),role:"luma",ts:Date.now(),
      text:String(p.text).slice(0,4000)});
    th.updatedAt=Date.now();render();
    return{requestId:act.requestId,ok:true,entityId:th.id,
      summary:"Balasan ditambahkan ke chat sementara."};
  }
  if(act.action==="summarize_thread"){
    return{requestId:act.requestId,ok:true,entityId:th.id,
      summary:"Chat sementara '"+th.title+"': "+th.messages.length+" entri.",
      data:{messageCount:th.messages.length}};
  }
  if(act.action==="read_transcript"){
    var turns=[];
    th.messages.filter(function(m){return m.transcript;}).forEach(function(m){
      (m.transcript.turns||[]).forEach(function(t){
        turns.push({speaker:t.speaker,text:t.text,atSec:t.atSec});});});
    if(!turns.length)
      return{requestId:act.requestId,ok:false,reason:"not_found",
        summary:"Chat sementara belum punya transkrip panggilan."};
    return{requestId:act.requestId,ok:true,entityId:th.id,
      summary:turns.length+" giliran transkrip chat sementara.",
      data:{turns:turns.slice(-60)}};
  }
  return null;
}
function executeWorkspaceAction(rawAct,opts){
  opts=opts||{};
  var act=normalizeActionEnvelope(rawAct);
  var cached=lumaActCached(state,act.requestId);
  if(cached)return Promise.resolve(cached);
  var tempResult=temporaryThreadAction(act);
  if(tempResult)return Promise.resolve(tempResult);
  var tierInfo=lumaActTier(state,act);
  if(tierInfo.tier==="destructive"){
    var bound=lumaActBindDeletes(state,act);
    /* Do not authorize a delete whose target is missing or ambiguous.
       No operation in the batch has run at this point. */
    if(bound.failure){
      lumaActRecord(state,bound.failure);save();
      if(opts.toast)toast(bound.failure.summary);
      return Promise.resolve(bound.failure);
    }
    act=bound.act;
    if(act.action==="reorganize_workspace")
      tierInfo.impact=tierInfo.impact.concat(bound.impact);
  }
  function run(confirmed){
    var out=lumaActExecute(state,act,
      {now:Date.now(),uid:uid,confirmed:confirmed});
    if(out.result.ok&&out.tier==="navigate"&&out.result.data){
      var navData=out.result.data;
      if(navData.groupId)collapsedGroups[navData.groupId]=false;
      if(navData.view==="studio")openStudio("doc");
      else closeStudio();
      setMobileSidebar(false);
    }
    save();render();
    if(out.result.ok&&act.action==="create_thread"){
      /* Created thread must be visible: clear sidebar search filter,
         uncollapse its group, open it, scroll to its first message. */
      searchQuery="";
      var created=threadById(out.result.entityId);
      if(created){
        if(created.groupId)collapsedGroups[created.groupId]=false;
        collapsedGroups["__none"]=false;
        state.prefs.activeThreadId=created.id;
        if(created.spaceId)state.prefs.activeSpaceId=created.spaceId;
        state.prefs.view="chat";
        save();render();scrollChatBottom();
      }
    }
    if(out.result.ok&&out.tier==="navigate"&&out.result.data&&
       out.result.data.view==="chat")scrollChatBottom();
    if(out.result.ok&&out.undo&&out.tier==="write"&&!opts.noUndo){
      var snap=out.undo;
      toast(out.result.summary,{actionLabel:"Urungkan",duration:8000,
        onAction:function(){
          var rep=lumaActRestore(state,snap);save();render();
          /* An undone action no longer counts as done in the
             running call's summary. */
          if(call.active)call.actions=call.actions.filter(function(s){
            return s!==out.result.summary;});
          if(rep&&rep.skipped&&rep.skipped.length)
            toast("Sebagian tidak diurungkan: sudah diubah lagi sejak aksi itu (konflik), perubahan terbaru dipertahankan");
          else toast("Perubahan diurungkan");
        }});
    }else if(opts.toast){
      toast(out.result.summary);
    }
    return out.result;
  }
  if(tierInfo.tier==="destructive"){
    if(opts.onPending)opts.onPending(tierInfo);
    return confirmActionCard(tierInfo.title,tierInfo.impact,
      actorLabel(act.actor),act.requestId).then(function(confirmed){
      if(!confirmed){
        var denied={requestId:act.requestId,ok:false,reason:"denied",
          summary:"Aksi dibatalkan pengguna."};
        lumaActRecord(state,denied);save();
        toast("Aksi dibatalkan");
        return denied;
      }
      return run(true);
    });
  }
  return Promise.resolve(run(false));
}
function executePiAction(agentId,act){
  act=act||{};act.actor="pi";
  executeWorkspaceAction(act).then(function(result){
    fetch("/api/agent/"+agentId+"/action-result",{method:"POST",
      headers:{"content-type":"application/json"},
      body:JSON.stringify(result)}).catch(function(){});
  });
}
function handleVoiceAction(ws,act){
  if(!act||!act.requestId)return;
  act.params=act.params||{};
  act.actor="voice";
  /* Thread actions without an explicit target mean the call thread,
     not whatever happens to be on screen. */
  var threadScoped={rename_thread:1,pin_thread:1,unpin_thread:1,
    delete_thread:1,move_thread:1,summarize_thread:1,read_transcript:1,
    reply_thread:1};
  if(threadScoped[act.action]&&!act.params.threadId&&
     !act.params.threadName&&call.threadId)
    act.params.threadId=call.threadId;
  function sendWs(payload){
    try{
      if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(payload));
    }catch(e){}
  }
  executeWorkspaceAction(act,{
    /* Destructive voice action: card appears on screen; tell the
       relay to hold the tool result while the user decides. */
    onPending:function(){
      sendWs({type:"action.pending",requestId:act.requestId,
        summary:"Menunggu konfirmasi pengguna di layar."});
      toast("Konfirmasi diperlukan di layar");
    }
  }).then(function(result){
    /* Only a successful, non-duplicate result counts as a done
       action in the call summary; denied/failed never recorded. */
    if(result.ok&&!result.duplicate&&call.active)
      call.actions.push(result.summary||act.action);
    if(result.ok&&!result.duplicate&&act.action!=="create_thread")
      toast(result.summary);
    sendWs({type:"action.result",requestId:result.requestId,
      ok:result.ok,summary:result.summary,entityId:result.entityId,
      reason:result.reason,data:result.data});
  });
}
/* ----- voice task execution (Gemini Live function calling) ----- */
/* ----- parallel live agents: registry, SSE + poll, Tugas list -----
   Every agent (chat spawn, voice spawn, or discovered via
   GET /api/agent) lives in liveAgents and updates independently:
   SSE per agent for log/status/action/done, 2.5 s list poll as
   fallback + discovery. Only agents spawned by this client
   (owned) execute Pi action round-trips here. */
var liveAgents={};
var agentStreams={};
function agentElapsedMs(a){
  var start=a.status==="antre"?(a.queuedAt||a.createdAt||a.startedAt)
    :(a.startedAt||a.createdAt||Date.now());
  return Math.max(0,(a.endedAt||Date.now())-start);
}
function fmtElapsed(ms){
  var sec=Math.floor(ms/1000);
  if(sec<60)return sec+" dtk";
  var m=Math.floor(sec/60),r=sec%60;
  if(m<60)return m+" mnt "+(r<10?"0":"")+r+" dtk";
  return Math.floor(m/60)+" jam "+(m%60)+" mnt";
}
function agentLastLog(a,n){
  var lines=String(a.logTail||"").split("\\n").filter(function(x){return x.trim();});
  return lines.slice(-(n||3)).join("\\n");
}
function liveAgentList(){
  var rank={berjalan:0,antre:1,gagal:2,dihentikan:3,selesai:4,menunggu:1};
  return Object.keys(liveAgents).map(function(id){return liveAgents[id];})
    .sort(function(x,y){
      return (rank[x.status]-rank[y.status])||
        ((y.createdAt||y.startedAt||0)-(x.createdAt||x.startedAt||0));
    });
}
function agentSignature(){
  return liveAgentList().map(function(a){
    return a.agentId+":"+a.status+":"+(a.logTail||"").length+":"+
      (a.queuePosition||"")+":"+(a.result||"").length;
  }).join("|");
}
function agentTerminal(status){
  return status==="selesai"||status==="gagal"||status==="dihentikan";
}
function syncAgentLink(a){
  var thread=a.threadId?threadById(a.threadId):null;
  var msg=messageInThread(thread,a.msgId);
  var dirty=false;
  function setIf(obj,key,value){
    if(value!==undefined&&obj[key]!==value){obj[key]=value;dirty=true;}
  }
  if(msg&&msg.subtasks&&msg.subtasks[0]){
    var sub=msg.subtasks[0],detail=agentLastLog(a,8);
    if(!detail&&!sub.agentId&&a.status==="antre")
      detail="Antre posisi "+(a.queuePosition||"")+", menunggu slot agen kosong";
    if(!detail&&!sub.agentId&&a.status==="berjalan")detail="Agen Pi berjalan";
    setIf(sub,"agentId",a.agentId);
    setIf(sub,"status",a.status);
    setIf(sub,"detail",detail||sub.detail);
    if(a.status==="selesai")setIf(sub,"progress",100);
  }
  if(a.taskId){
    var task=state.tasks.filter(function(x){return x.id===a.taskId;})[0];
    if(task&&task.steps[0]){
      setIf(task.steps[0],"status",a.status);
      setIf(task.steps[0],"detail",agentLastLog(a,8)||task.steps[0].detail);
      if(a.status==="selesai")setIf(task.steps[0],"progress",100);
    }
  }
  /* A terminal status event can precede done; only a completion
     payload (SSE done or API snapshot) can finalize the card. Reconcile
     by ID and text so late files and reloaded card objects also update. */
  if(msg&&a.endedAt&&agentTerminal(a.status)){
    var ok=a.status==="selesai";
    var files=(a.files||[]).map(function(f){return f.name;}).join(", ");
    var text=(a.result||(ok?"Agen selesai tanpa hasil teks."
      :"Agen tidak menyelesaikan tugas."))+
      (files?"\\n\\nFile hasil: "+files:"")+
      (a.error?"\\n\\nCatatan: "+a.error:"");
    if(msg.text!==text){setIf(msg,"text",text);thread.updatedAt=Date.now();}
    if(!a.notified){
      a.notified=true;
      toast(ok?"Tugas agen selesai":"Tugas agen "+a.status);
    }
  }
  if(dirty)save(); /* poll without mutation must not overwrite tabs */
  return dirty;
}
function mergeLiveAgent(info,link){
  if(!info||!info.agentId)return null;
  var a=liveAgents[info.agentId]||{agentId:info.agentId};
  /* An older, active poll/ack must not undo an observed completion. */
  if(!a.endedAt||agentTerminal(info.status)){
    ["task","brief","status","createdAt","queuedAt","startedAt","endedAt",
     "queuePosition","logTail","result","error","files"].forEach(function(k){
      if(info[k]!==undefined)a[k]=info[k];
    });
  }
  if(link)Object.keys(link).forEach(function(k){a[k]=link[k];});
  if(a.threadId&&!a.threadTitle){
    var th=threadById(a.threadId);
    if(th)a.threadTitle=th.title;
  }
  liveAgents[a.agentId]=a;
  ensureAgentStream(a);
  return a;
}
function refreshAgentDetail(agentId){
  fetch("/api/agent/"+agentId).then(function(r){if(r.ok)return r.json();})
  .then(function(info){
    var a=mergeLiveAgent(info);
    if(a){syncAgentLink(a);renderView();renderTopbar();}
  }).catch(function(){});
}
function ensureAgentStream(a){
  if(agentStreams[a.agentId])return;
  if(a.endedAt&&agentTerminal(a.status))return;
  var es;
  try{es=new EventSource("/api/agent/"+a.agentId+"/events");}
  catch(e){return;}
  agentStreams[a.agentId]=es;
  es.onmessage=function(ev){
    var eid=Number(ev.lastEventId||0);
    if(eid&&a.lastEventId&&eid<=a.lastEventId)return; /* replay dedupe */
    if(eid)a.lastEventId=eid;
    var e;try{e=JSON.parse(ev.data);}catch(err){return;}
    var before=agentSignature();
    if(e.type==="log"&&e.line){
      a.logTail=((a.logTail||"")+e.line+"\\n").slice(-65536);
    }else if(e.type==="status"&&e.status&&!a.endedAt){
      a.status=e.status;
      if(e.status==="berjalan"&&!a.startedAt)a.startedAt=Date.now();
    }else if(e.type==="action"&&e.action){
      if(a.owned)executePiAction(a.agentId,e.action);
    }else if(e.type==="done"){
      es.close();delete agentStreams[a.agentId];
      a.status=e.status||a.status;
      if(e.result)a.result=e.result;
      if(e.error)a.error=e.error;
      a.endedAt=a.endedAt||Date.now();
      refreshAgentDetail(a.agentId);
    }
    if(syncAgentLink(a)||agentSignature()!==before){renderView();renderTopbar();}
  };
  es.onerror=function(){/* EventSource retries; poll is fallback */};
}
function refreshLiveAgents(){
  fetch("/api/agent").then(function(r){
    if(!r.ok)throw new Error("agent list "+r.status);
    return r.json();
  }).then(function(d){
    var before=agentSignature(),linksChanged=false;
    (d.agents||[]).forEach(function(info){
      var a=mergeLiveAgent(info);
      if(a&&syncAgentLink(a))linksChanged=true;
    });
    if(linksChanged||agentSignature()!==before){renderView();renderTopbar();}
  }).catch(function(){});
}
function stopLiveAgent(agentId){
  /* Optimistic: badge counts active only, drop immediately. */
  var a=liveAgents[agentId];
  if(a){a.status="dihentikan";
    var tk=a.taskId?state.tasks.filter(function(x){return x.id===a.taskId;})[0]:null;
    if(tk&&tk.steps[0])tk.steps[0].status="dihentikan";
    save();}
  renderView();renderTopbar();
  fetch("/api/agent/"+agentId+"/stop",{method:"POST"})
  .then(function(){toast("Menghentikan agen…");refreshLiveAgents();})
  .catch(function(){toast("Gagal menghentikan agen");});
}
function openAgentDetail(agentId){
  expandedAgents[agentId]=true;
  setView("tugas");
  setTimeout(function(){
    var node=document.getElementById("agent-"+agentId);
    if(node&&node.scrollIntoView)node.scrollIntoView({block:"start"});
  },60);
}
function handleVoiceAgentStarted(m){
  if(call.active)call.actions.push(
    (m.status==="antre"?"Tugas agen masuk antrean: ":"Agen Pi dijalankan: ")+
    String(m.task||"tugas"));
  var thread=threadById(call.threadId)||activeThread()||newThread();
  var title="Agen Pi: "+String(m.task||"tugas").slice(0,60);
  var status=m.status==="antre"?"antre":"berjalan";
  var msg={id:uid("m"),role:"luma",ts:Date.now(),
    text:status==="antre"
      ?"Tugas masuk antrean agen: "+String(m.task||"tugas")
      :"Saya jalankan agen untuk mengerjakannya: "+String(m.task||"tugas"),
    subtasks:[{id:uid("st"),title:title,status:status,agentId:m.agentId,
      detail:status==="antre"?"Antre, menunggu slot agen kosong"
        :"Agen Pi berjalan (diminta lewat suara)",progress:10}]};
  thread.messages.push(msg);
  thread.updatedAt=Date.now();
  var task=null;
  if(thread!==temporaryThread){
    task={id:uid("task"),title:String(m.task||"Tugas agen").slice(0,80),
      createdAt:Date.now(),steps:[{id:uid("st"),title:title,status:status,
      detail:"Agen Pi "+status,progress:10,preview:""}]};
    state.tasks.unshift(task);
  }
  var a=mergeLiveAgent({agentId:m.agentId,task:String(m.task||"Tugas agen"),
    status:status,queuePosition:m.queuePosition,createdAt:Date.now(),
    queuedAt:Date.now(),startedAt:Date.now(),logTail:""},
    {owned:true,source:"suara",threadId:thread.id,msgId:msg.id,
     taskId:task?task.id:null,threadTitle:thread.title});
  if(a)syncAgentLink(a);
  save();render();scrollChatBottom();
  if(!a||!agentTerminal(a.status))
    toast(status==="antre"?"Tugas agen masuk antrean":"Agen mulai mengerjakan tugas");
}
function handleVoiceAgentDone(m){
  var a=mergeLiveAgent({agentId:m.agentId,status:m.status,
    result:m.result,error:m.error,endedAt:Date.now()});
  if(a)syncAgentLink(a);
  if(a&&!a.threadId){
    var thread=threadById(call.threadId)||activeThread()||newThread();
    thread.messages.push({id:uid("m"),role:"luma",ts:Date.now(),
      text:m.result||"Agen selesai."});
    thread.updatedAt=Date.now();
    a.threadId=thread.id;a.threadTitle=thread.title;
  }
  save();render();scrollChatBottom();
}
function spawnAgent(thread,msg,task,act,introText){
  var link={owned:true,source:"chat",threadId:thread.id,msgId:msg.id,
    taskId:task?task.id:null,threadTitle:thread.title};
  var title="Agen Pi: "+String(act.task||"tugas").slice(0,60);
  msg.subtasks=[{id:uid("st"),title:title,status:"menunggu",
    detail:"Mengirim tugas ke agen…",progress:5}];
  msg.text=introText||"Saya jalankan agen untuk mengerjakannya.";
  if(task)task.steps=[{id:uid("st"),title:title,status:"menunggu",
    detail:"Mengirim tugas ke agen…",progress:5,preview:""}];
  /* Agent runs independently: composer is free for parallel spawns. */
  finishGenerating(msg.id);
  save();render();updateComposerButtons();scrollChatBottom();
  fetch("/api/agent",{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({task:String(act.task||"Tugas agen").slice(0,120),
      brief:String(act.brief||act.task||"").slice(0,4000),
      idempotencyKey:act.requestId||uid("spawn"),
      snapshot:workspaceSnapshot()})})
  .then(function(r){
    if(r.status===401){checkAuth();throw new Error("belum_login");}
    if(r.status===503)throw new Error("gerbang_belum_siap");
    if(r.status===429)throw new Error("agent_antre_penuh");
    if(!r.ok)throw new Error("agent "+r.status);
    return r.json();
  })
  .then(function(d){
    /* A poll may already have observed this agent while POST was pending. */
    var known=liveAgents[d.agentId];
    var a=mergeLiveAgent({agentId:d.agentId,
      task:String(act.task||"Tugas agen").slice(0,120),
      brief:String(act.brief||act.task||"").slice(0,4000),
      status:d.status,queuePosition:d.queuePosition,
      createdAt:known?known.createdAt:Date.now()},link);
    syncAgentLink(a);
    if(agentTerminal(a.status)){
      if(!a.endedAt)refreshAgentDetail(a.agentId);
    }else{
      toast(a.status==="antre"?"Tugas agen masuk antrean":"Agen mulai mengerjakan tugas");
    }
    render();scrollChatBottom();
  })
  .catch(function(err){
    var card=messageInThread(threadById(link.threadId),link.msgId);
    var s=card&&card.subtasks&&card.subtasks[0];
    if(s){
      s.status="gagal";
      s.detail=err.message==="gerbang_belum_siap"
        ?"Gerbang akses belum diatur di server (LUMA_ACCESS_PASSWORD)."
        :err.message==="agent_antre_penuh"?"Antrean agen sedang penuh."
        :err.message==="belum_login"?"Silakan masuk dulu."
        :"Gagal menjalankan agen: "+err.message;
    }
    var currentTask=state.tasks.find(function(t){return t.id===link.taskId;});
    if(currentTask&&currentTask.steps[0])currentTask.steps[0].status="gagal";
    save();render();updateComposerButtons();
  });
}
/* ================= init ================= */
function cycleSidebar(){
  var order=["expanded","mini","hidden"];
  var i=order.indexOf(state.prefs.sidebar);
  state.prefs.sidebar=order[(i+1)%order.length];
  save();renderSidebar();
  toast("Sidebar: "+{expanded:"diperluas",mini:"rail mini",hidden:"disembunyikan"}[state.prefs.sidebar]);
}
function init(){
  document.documentElement.dataset.theme=state.prefs.theme;
  $("#hamburger").innerHTML=ICON.menu;
  $("#sidebar-toggle").innerHTML=ICON.panel;
  $("#panggil-ic").innerHTML=ICON.phone;
  $("#hamburger").onclick=function(){setMobileSidebar(!$("#sidebar").classList.contains("mobile-open"));};
  $("#sidebar-scrim").onclick=function(){setMobileSidebar(false);};
  document.addEventListener("keydown",function(e){if(e.key==="Escape")setMobileSidebar(false);});
  $("#sidebar-toggle").onclick=cycleSidebar;
  $("#panggil-btn").onclick=startCall;
  document.addEventListener("keydown",function(e){
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="b"){
      e.preventDefault();cycleSidebar();
    }
    if(e.key==="Escape"){dismissModal();closeStudio();}
  });
  window.addEventListener("resize",function(){renderSidebar();});
  wireComposer();
  trackComposerHeight();
  wireOrb();
  wireCallWindow();
  wireLogin();
  checkAuth();
  refreshLiveAgents();
  setInterval(refreshLiveAgents,2500);
  /* Timer tick updates elapsed text only — a full renderView every
     second breaks scroll/clicks on mobile. */
  setInterval(function(){
    if(state.prefs.view!=="tugas")return;
    document.querySelectorAll("[data-agent-elapsed]").forEach(function(n){
      var a=liveAgents[n.getAttribute("data-agent-elapsed")];
      if(a)n.textContent=fmtElapsed(agentElapsedMs(a));
    });
  },1000);
  render();
  updateComposerButtons();
  scrollChatBottom();
}
init();
</script>
</body>
</html>
`;
