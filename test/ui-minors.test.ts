import { describe, expect, test } from "bun:test";
import { APP_PAGE_HTML } from "../src/app-page";
describe("ui minors",()=>{
 test("no pre-auth flash",()=>{
  expect(APP_PAGE_HTML).toContain('<body class="auth-pending">');
  expect(APP_PAGE_HTML).toContain("body.auth-pending #app");
  expect(APP_PAGE_HTML).toContain('classList.remove("auth-pending")');
 });
 test("thread actions hover/focus desktop, touch visible",()=>{
  expect(APP_PAGE_HTML).toContain(".sb-item:focus-within .row-actions");
  expect(APP_PAGE_HTML).toContain(".thread-row:focus-within .row-actions");
  expect(APP_PAGE_HTML).toContain("@media (hover:none){.row-actions{display:flex}}");
 });
 test("send disabled empty",()=>{
  expect(APP_PAGE_HTML).toContain('id="send-btn" aria-label="Kirim pesan" disabled');
  expect(APP_PAGE_HTML).toContain('$("#send-btn").disabled=!hasText;');
  expect(APP_PAGE_HTML).toContain("#send-btn:disabled");
 });
 test("resumption already in main: handle memory, goaway reconnect",async()=>{
  const up=await Bun.file("src/gemini-upstream.ts").text();
  expect(up).toContain("sessionResumption");
  expect(up).toContain("resumption complete");
  expect(up).not.toContain("console.log(handle");
 });
});
