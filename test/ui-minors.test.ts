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

function extract(name:string,next:string){
 const a=APP_PAGE_HTML.indexOf("function "+name);
 const b=APP_PAGE_HTML.indexOf("function "+next,a);
 if(a<0||b<0)throw new Error("extract "+name);
 return APP_PAGE_HTML.slice(a,b);
}
describe("Dot 82 fixes",()=>{
 test("Edit programmatically refreshes send state (behavioral)",()=>{
  const els:any={
   "#composer-input":{value:"",style:{},focus(){}},
   "#send-btn":{disabled:true,style:{}},
   "#stop-btn":{style:{}},
   "#edit-banner":{style:{}},
  };
  const src=extract("messageAction","toggleSpeak")+extract("updateComposerButtons","wireComposer");
  const fn=new Function("$","findMessage","autoGrow","toast","generating",
   src+"; return messageAction;")(
   (s:string)=>els[s],()=>({text:"halo edit"}),()=>{},()=>{},false);
  fn("edit","m1");
  expect(els["#composer-input"].value).toBe("halo edit");
  expect(els["#send-btn"].disabled).toBe(false);
  expect(els["#edit-banner"].style.display).toBe("flex");
 });
 test("sidebar/history rows are non-button with separate buttons",()=>{
  expect(APP_PAGE_HTML).not.toContain("<button class='sb-item");
  expect(APP_PAGE_HTML).toContain("<div class='sb-item");
  expect(APP_PAGE_HTML).toContain("<button class='sb-main' data-thread=");
  expect(APP_PAGE_HTML).toContain("<button class='sb-main' data-space=");
  expect(APP_PAGE_HTML).toContain("</button>\"+rowActions(t)+\"</div>");
  expect(APP_PAGE_HTML).toContain("<div class='thread-row'><button class='thread-main' data-thread=");
  expect(APP_PAGE_HTML).not.toContain("class='thread-row' data-thread=");
  // main button focus reveals sibling actions via focus-within
  expect(APP_PAGE_HTML).toContain(".sb-item:focus-within .row-actions");
  expect(APP_PAGE_HTML).toContain(".thread-row:focus-within .row-actions");
 });
 async function authCase(resp:any){
  const gate:any={classes:new Set<string>(),classList:{
   add:(c:string)=>gate.classes.add(c),remove:(c:string)=>gate.classes.delete(c)}};
  const err:any={textContent:""};
  const title:any={textContent:""},desc:any={textContent:""};
  const pass:any={disabled:false,style:{}},btn:any={disabled:false,style:{}};
  const els:any={"#login-gate":gate,"#login-err":err,"#login-title":title,
   "#login-desc":desc,"#login-pass":pass,"#login-btn":btn};
  const body:any={classes:new Set(["auth-pending"]),classList:{
   add:(c:string)=>body.classes.add(c),remove:(c:string)=>body.classes.delete(c)}};
  const src=extract("checkAuth","wireLogin");
  const fn=new Function("fetch","document","$",
   src+"; return checkAuth;")(
   async()=>resp,{body},(s:string)=>els[s]);
  fn();
  await new Promise(r=>setTimeout(r,0));
  await new Promise(r=>setTimeout(r,0));
  return {gate,err,body,title,desc,pass,btn};
 }
 test("auth status ok+valid schema authed hides gate",async()=>{
  const r=await authCase({ok:true,status:200,json:async()=>({gate:"configured",authed:true})});
  expect(r.gate.classes.has("show")).toBe(false);
  expect(r.gate.classes.has("setup")).toBe(false);
  expect(r.body.classes.has("auth-pending")).toBe(false);
  expect(r.err.textContent).toBe("");
 });
 test("auth status error JSON stays gate error (no fail-open)",async()=>{
  const r=await authCase({ok:false,status:503,json:async()=>({error:"gerbang_belum_siap"})});
  expect(r.gate.classes.has("show")).toBe(true);
  expect(r.err.textContent).toContain("Tidak bisa memeriksa sesi");
 });
 test("auth status invalid schema stays gate error",async()=>{
  for(const bad of [{},{gate:"configured"},{gate:"x",authed:true},{gate:"configured",authed:"yes"},null]){
   const r=await authCase({ok:true,status:200,json:async()=>bad});
   expect(r.gate.classes.has("show")).toBe(true);
   expect(r.err.textContent).toContain("Tidak bisa memeriksa sesi");
  }
 });
 test("auth status unauthed configured shows gate without error",async()=>{
  const r=await authCase({ok:true,status:200,json:async()=>({gate:"configured",authed:false})});
  expect(r.gate.classes.has("show")).toBe(true);
  expect(r.gate.classes.has("setup")).toBe(false);
  expect(r.body.classes.has("auth-pending")).toBe(true);
  expect(r.pass.disabled).toBe(false);
  expect(r.btn.disabled).toBe(false);
  expect(r.err.textContent).toBe("");
 });
 test("not_configured unauthed is setup state, workspace stays closed",async()=>{
  const r=await authCase({ok:true,status:200,json:async()=>({gate:"not_configured",authed:false})});
  expect(r.gate.classes.has("show")).toBe(true);
  expect(r.gate.classes.has("setup")).toBe(true);
  expect(r.body.classes.has("auth-pending")).toBe(true);
  expect(r.title.textContent).toContain("belum siap");
  expect(r.desc.textContent).toContain("LUMA_ACCESS_PASSWORD");
  expect(r.desc.textContent).toContain("Atur");
  expect(r.pass.disabled).toBe(true);
  expect(r.btn.disabled).toBe(true);
  expect(r.pass.style.display).toBe("none");
  expect(r.btn.style.display).toBe("none");
 });
 test("disabled authed opens workspace (valid dev state)",async()=>{
  const r=await authCase({ok:true,status:200,json:async()=>({gate:"disabled",authed:true})});
  expect(r.gate.classes.has("show")).toBe(false);
  expect(r.gate.classes.has("setup")).toBe(false);
  expect(r.body.classes.has("auth-pending")).toBe(false);
  expect(r.err.textContent).toBe("");
 });
 test("contradictory gate states never open workspace",async()=>{
  for(const bad of [{gate:"disabled",authed:false},{gate:"not_configured",authed:true}]){
   const r=await authCase({ok:true,status:200,json:async()=>bad});
   expect(r.gate.classes.has("show")).toBe(true);
   expect(r.gate.classes.has("setup")).toBe(true);
   expect(r.body.classes.has("auth-pending")).toBe(true);
  }
 });
});
