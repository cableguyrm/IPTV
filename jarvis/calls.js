// "Jarvis calls you": scheduled calls rung by the Termux server (serve.py),
// plus the full-screen incoming-call screen and hands-free call conversation.

import * as voice from "./voice.js";

export { parseWhen, extractMessage, describeTime } from "./callparse.js";

// ---------------- Server API (serve.py) ----------------
async function api(path, opts = {}) {
  const r = await fetch(`api/${path}`, { ...opts, headers: { "X-Jarvis": "1", "Content-Type": "application/json", ...(opts.headers || {}) } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
let serverStatus = null;
export async function status() {
  try { serverStatus = await api("status"); } catch { serverStatus = { ok: false, termuxApi: false }; }
  return serverStatus;
}

// Fallback when the server can't schedule (e.g. old server): ring in-page if it's open.
const localCalls = new Map();

export async function schedule(at, message) {
  try {
    const c = await api("calls", { method: "POST", body: JSON.stringify({ at, message }) });
    const st = serverStatus || (await status());
    return { ...c, mode: st.termuxApi ? "server" : "server-no-api" };
  } catch {
    const id = `local-${Date.now()}`;
    const c = { id, at, message, status: "scheduled" };
    c.timer = setTimeout(() => { c.status = "ringing"; showIncoming(c); }, Math.max(0, at - Date.now()));
    localCalls.set(id, c);
    return { ...c, mode: "local" };
  }
}

export async function list() {
  let items = [];
  try { items = (await api("calls")).calls; } catch { /* server unavailable */ }
  for (const c of localCalls.values()) if (c.status === "scheduled") items.push(c);
  return items.sort((a, b) => a.at - b.at);
}

export async function cancelAll() {
  let n = 0;
  try { n = (await api("calls/cancel-all", { method: "POST" })).cancelled; } catch { /* ignore */ }
  for (const c of localCalls.values()) if (c.status === "scheduled") { clearTimeout(c.timer); c.status = "cancelled"; n++; }
  return n;
}

const mark = (c, action) => (c.id.startsWith("local-") ? Promise.resolve() : api(`calls/${c.id}/${action}`, { method: "POST" }).catch(() => {}));

// ---------------- Incoming-call screen ----------------
let ctx = null;        // provided by app.js: { title, converse, stopAll, setCallMode, waitSpeechDone, addMsg }
let active = null;     // the call currently on screen
let ringer = null;

export function init(appCtx) {
  ctx = appCtx;
  const q = new URLSearchParams(location.search).get("call");
  if (q) openById(q);
  // While the app is visible, pick up a call the server is ringing.
  setInterval(pollRinging, 4000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) pollRinging(); });
}

async function openById(id) {
  try {
    const c = await api(`calls/${id}`);
    if (c.status === "ringing" || c.status === "missed" || c.status === "scheduled") showIncoming(c);
  } catch { /* unknown call */ }
}

async function pollRinging() {
  if (active || document.hidden) return;
  try {
    const { calls } = await api("calls");
    const c = calls.find((x) => x.status === "ringing");
    if (c) showIncoming(c);
  } catch { /* server unavailable */ }
}

function startRinger() {
  try {
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    const beep = () => {
      [880, 1175, 1568].forEach((f, i) => {
        const o = ac.createOscillator(), g = ac.createGain();
        o.frequency.value = f; o.type = "sine";
        g.gain.setValueAtTime(0, ac.currentTime + i * 0.24);
        g.gain.linearRampToValueAtTime(0.2, ac.currentTime + i * 0.24 + 0.02);
        g.gain.linearRampToValueAtTime(0, ac.currentTime + i * 0.24 + 0.2);
        o.connect(g).connect(ac.destination);
        o.start(ac.currentTime + i * 0.24); o.stop(ac.currentTime + i * 0.24 + 0.22);
      });
      navigator.vibrate?.([500, 300, 500]);
    };
    beep();
    const iv = setInterval(beep, 3000);
    ringer = { stop: () => { clearInterval(iv); ac.close().catch(() => {}); navigator.vibrate?.(0); } };
  } catch { ringer = null; }
}
function stopRinger() { ringer?.stop(); ringer = null; }

const $ = (id) => document.getElementById(id);

export function showIncoming(c) {
  if (active) return;
  active = { call: c, connected: false, ended: false, started: 0, tick: null };
  $("call-screen").hidden = false;
  $("call-screen").dataset.state = "ringing";
  $("call-status").textContent = "Incoming call…";
  $("call-topic").textContent = c.message ? `“${c.message}”` : "";
  $("call-answer").hidden = false;
  $("call-decline").querySelector("span").textContent = "Decline";
  startRinger();
}

function closeScreen() {
  stopRinger();
  clearInterval(active?.tick);
  $("call-screen").hidden = true;
  active = null;
  ctx?.setCallMode(false);
  history.replaceState(null, "", location.pathname);
}

async function decline() {
  if (!active) return;
  if (active.connected) return hangUp();
  mark(active.call, "decline");
  closeScreen();
}

function hangUp(spoken) {
  if (!active || active.ended) return;
  active.ended = true;
  ctx.stopAll();
  const done = () => { ctx.addMsg("sys", `Call ended · ${fmt(Date.now() - active.started)}`); closeScreen(); };
  if (spoken) {
    $("call-status").textContent = "Ending call…";
    voice.speak(spoken).then(done);
  } else done();
}

const fmt = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const BYE = /\b(bye|goodbye|good bye|hang up|end (the )?call|that'?s all|that is all|nothing( else)?|no thanks?|no thank you|i'?m good|we'?re done|stop the call)\b/;

async function answer() {
  if (!active || active.connected) return;
  stopRinger();
  const a = active;
  a.connected = true;
  a.started = Date.now();
  mark(a.call, "answer");
  $("call-screen").dataset.state = "connected";
  $("call-answer").hidden = true;
  $("call-decline").querySelector("span").textContent = "Hang up";
  a.tick = setInterval(() => { $("call-status").textContent = `Connected · ${fmt(Date.now() - a.started)}`; }, 1000);
  ctx.setCallMode(true);

  const h = new Date().getHours();
  const part = h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  const opener = `${part}, ${ctx.title()}. ${a.call.message ? `You asked me to call you about ${a.call.message}.` : "You asked me to call you."} Is there anything else you need?`;
  ctx.addMsg("bot", opener);
  await voice.speak(opener);

  let silences = 0;
  while (active === a && !a.ended) {
    let heard = "";
    try {
      $("call-screen").dataset.state = "listening";
      heard = await voice.listenOnce({ onInterim: (t) => { $("call-topic").textContent = t ? `“${t}”` : ""; } });
    } catch (e) {
      if (e.message === "not-allowed") { hangUp(); ctx.addMsg("sys", "Microphone access is needed for calls."); return; }
    }
    if (active !== a || a.ended) return;
    $("call-screen").dataset.state = "connected";
    $("call-topic").textContent = "";
    if (!heard) {
      if (++silences >= 2) return hangUp(`I'll let you go, ${ctx.title()}. Goodbye.`);
      await voice.speak("Are you still there?");
      continue;
    }
    silences = 0;
    if (BYE.test(heard.toLowerCase())) return hangUp(`Very well, ${ctx.title()}. Goodbye.`);
    await ctx.converse(heard);
    await ctx.waitSpeechDone();
  }
}

export function bindScreen() {
  $("call-answer").onclick = answer;
  $("call-decline").onclick = decline;
}
