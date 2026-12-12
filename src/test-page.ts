/**
 * Minimal public test page for the Luma relay (testing only).
 * Served at GET /test (the full Luma UI is at GET /) so Rizky can
 * open https://luma.halotec.my.id/test on any device, allow the mic,
 * and talk to Luma through the relay.
 * Same protocol as the Space client: PCM16 16 kHz up, PCM16 24 kHz
 * down, transcript turns, barge-in flush on {"type":"interrupted"}.
 */

export const TEST_PAGE_HTML = `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Luma — Uji Suara</title>
<style>
  body { font-family: system-ui, sans-serif; background:#111; color:#f5f5f5;
         margin:0; padding:24px; max-width:640px; margin-inline:auto; }
  h1 { font-size:20px; margin:0 0 4px; }
  p.sub { color:#aaa; margin:0 0 20px; font-size:14px; }
  button { font-size:16px; padding:12px 28px; border-radius:999px; border:1px solid #555;
           background:#f5f5f5; color:#111; cursor:pointer; }
  button.stop { background:#111; color:#f5f5f5; }
  #status { margin:16px 0; font-size:14px; color:#ccc; }
  #turns { display:flex; flex-direction:column; gap:8px; }
  .turn { padding:10px 14px; border-radius:14px; background:#222; font-size:15px; }
  .turn.anda { background:#333; align-self:flex-end; }
  .turn .who { font-size:11px; color:#999; display:block; margin-bottom:2px; }
  .turn.interim { opacity:.55; font-style:italic; }
</style>
</head>
<body>
<h1>Luma — Uji Suara</h1>
<p class="sub">Halaman uji relay. Ketuk Mulai, izinkan mikrofon, lalu bicara.</p>
<button id="btn">Mulai</button>
<div id="status">Siaga</div>
<div id="diag" style="font-size:12px;color:#888;margin-bottom:12px"></div>
<div id="turns"></div>
<script>
const btn = document.getElementById("btn");
const statusEl = document.getElementById("status");
const diagEl = document.getElementById("diag");
const turnsEl = document.getElementById("turns");
let ws = null, stream = null, micCtx = null, processor = null;
let playCtx = null, playHead = 0, sources = [], running = false;
let sentChunks = 0, recvFrames = 0, micLevel = 0;

function diag() {
  diagEl.textContent = "mic terkirim: " + sentChunks + " chunk · level: " +
    micLevel.toFixed(3) + " · audio Luma diterima: " + recvFrames + " frame" +
    (micCtx ? " · micCtx: " + micCtx.state + " " + micCtx.sampleRate + "Hz" : "");
}

function setStatus(t) { statusEl.textContent = t; }

function addTurn(speaker, text, final) {
  const cls = "turn" + (speaker === "Anda" ? " anda" : "") + (final ? "" : " interim");
  const last = turnsEl.lastElementChild;
  if (last && last.dataset.speaker === speaker && last.dataset.final === "0") {
    last.className = cls; last.dataset.final = final ? "1" : "0";
    last.querySelector(".txt").textContent = text;
  } else {
    const d = document.createElement("div");
    d.className = cls; d.dataset.speaker = speaker; d.dataset.final = final ? "1" : "0";
    d.innerHTML = '<span class="who"></span><span class="txt"></span>';
    d.querySelector(".who").textContent = speaker;
    d.querySelector(".txt").textContent = text;
    turnsEl.appendChild(d);
  }
  window.scrollTo(0, document.body.scrollHeight);
}

function flushPlayback() {
  for (const s of sources) { try { s.stop(); } catch {} }
  sources = []; playHead = 0;
}

function playPcm24k(buf) {
  recvFrames++; diag();
  if (!playCtx) playCtx = new AudioContext();
  if (playCtx.state === "suspended") playCtx.resume();
  const i16 = new Int16Array(buf);
  const audio = playCtx.createBuffer(1, i16.length, 24000);
  const ch = audio.getChannelData(0);
  for (let i = 0; i < i16.length; i++) ch[i] = i16[i] / 32768;
  const src = playCtx.createBufferSource();
  src.buffer = audio; src.connect(playCtx.destination);
  const now = playCtx.currentTime;
  if (playHead < now + 0.04) playHead = now + 0.04;
  src.start(playHead);
  playHead += audio.duration;
  sources.push(src);
  src.onended = () => { sources = sources.filter(s => s !== src); };
}

function floatToPcm16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const v = Math.max(-1, Math.min(1, f32[i]));
    out[i] = v < 0 ? v * 32768 : v * 32767;
  }
  return out.buffer;
}

function downsample(f32, fromRate, toRate) {
  if (fromRate === toRate) return f32;
  const ratio = fromRate / toRate;
  const len = Math.floor(f32.length / ratio);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) out[i] = f32[Math.floor(i * ratio)];
  return out;
}

async function start() {
  btn.disabled = true;
  sentChunks = 0; recvFrames = 0; micLevel = 0;
  // Create + resume audio contexts inside the click gesture so mobile
  // browsers don't leave them suspended (silent mic / no playback).
  if (!playCtx) playCtx = new AudioContext();
  playCtx.resume();
  micCtx = new AudioContext();
  micCtx.resume();
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    setStatus("Mikrofon ditolak: " + e.message); btn.disabled = false; return;
  }
  ws = new WebSocket("wss://" + location.host + "/ws");
  ws.binaryType = "arraybuffer";
  ws.onmessage = (ev) => {
    if (typeof ev.data !== "string") { playPcm24k(ev.data); return; }
    const m = JSON.parse(ev.data);
    if (m.type === "status") {
      setStatus(m.label + " — " + (m.message || ""));
      if (m.status === "siaga") {
        ws.send(JSON.stringify({ type: "session.start", language: "id-ID",
          sampleRate: 16000, encoding: "pcm16" }));
      }
      if (m.status === "terhubung") startMic();
    } else if (m.type === "transcript") {
      addTurn(m.speaker, m.text, m.final);
    } else if (m.type === "interrupted") {
      flushPlayback();
    } else if (m.type === "error") {
      setStatus("Error: " + (m.message || m.code));
    } else if (m.type === "session.closed") {
      setStatus("Sesi ditutup.");
    }
  };
  ws.onclose = () => { if (running) stop(false); };
  ws.onerror = () => setStatus("Koneksi WebSocket gagal.");
  running = true;
  btn.textContent = "Berhenti"; btn.className = "stop"; btn.disabled = false;
  setStatus("Menghubungkan…");
}

function startMic() {
  if (!micCtx) micCtx = new AudioContext();
  micCtx.resume();
  const src = micCtx.createMediaStreamSource(stream);
  processor = micCtx.createScriptProcessor(4096, 1, 1);
  processor.onaudioprocess = (e) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const input = e.inputBuffer.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < input.length; i++) peak = Math.max(peak, Math.abs(input[i]));
    micLevel = peak;
    const f32 = downsample(input, micCtx.sampleRate, 16000);
    ws.send(floatToPcm16(f32));
    sentChunks++;
    if (sentChunks % 5 === 0) diag();
  };
  src.connect(processor); processor.connect(micCtx.destination);
  diag();
}

function stop(sendStop = true) {
  running = false;
  if (ws && ws.readyState === WebSocket.OPEN) {
    if (sendStop) ws.send(JSON.stringify({ type: "session.stop" }));
    ws.close();
  }
  ws = null;
  if (processor) { processor.disconnect(); processor = null; }
  if (micCtx) { micCtx.close(); micCtx = null; }
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  flushPlayback();
  btn.textContent = "Mulai"; btn.className = ""; btn.disabled = false;
  setStatus("Siaga");
}

btn.onclick = () => running ? stop(true) : start();
</script>
</body>
</html>
`;
