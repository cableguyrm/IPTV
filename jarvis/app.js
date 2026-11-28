import { store } from "./store.js";
import { handleLocal } from "./skills.js";
import * as brain from "./brain.js";
import * as voice from "./voice.js";
import * as calls from "./calls.js";

export const BUILD = 8;
const $ = (id) => document.getElementById(id);
const els = {
  log: $("log"), input: $("input"), composer: $("composer"), mic: $("mic-btn"),
  reactor: $("reactor"), stateLabel: $("state-label"), pill: $("status-pill"),
  loadBar: $("load-bar"), loadFill: $("load-fill"), loadText: $("load-text"),
  settings: $("settings"), settingsBtn: $("settings-btn"), installBtn: $("install-btn"),
  modelSelect: $("model-select"), loadModelBtn: $("load-model-btn"), deleteModelBtn: $("delete-model-btn"),
  autoload: $("autoload"), gpuNote: $("gpu-note"), storageNote: $("storage-note"),
  voiceSelect: $("voice-select"), rate: $("rate"), pitch: $("pitch"),
  speakReplies: $("speak-replies"), wakeWord: $("wake-word"), testVoice: $("test-voice"),
  userName: $("user-name"), userTitle: $("user-title"), compat: $("compat"), engine: $("engine-select"), clearChat: $("clear-chat"), clearAll: $("clear-all"),
};

// ---------------- State ----------------
const DEFAULTS = {
  model: brain.DEFAULT_MODEL, autoload: true, voiceURI: "", rate: 1, pitch: 0.9,
  speakReplies: true, wakeWord: false, forceF32: false, engine: "", userName: "", userTitle: "sir",
};
const settings = { ...DEFAULTS, ...store.get("settings", {}) };
const saveSettings = () => store.set("settings", settings);
brain.setForceF32(settings.forceF32);
const canRun = () => settings.engine === "cpu" || gpu.ok;
let history = store.get("history", []); // [{role, content}]
let gpu = { ok: false };
let busy = false;
let listening = false;
let lostCount = 0;

const title = () => settings.userTitle?.trim() || settings.userName || "sir";

// ---------------- UI helpers ----------------
const STATE_TEXT = {
  idle: "Tap the core to speak",
  listening: "Listening…",
  thinking: "Processing…",
  speaking: "Speaking — tap to interrupt",
  loading: "Bringing the AI brain online…",
};
function setState(s, label) {
  els.reactor.dataset.state = s;
  els.stateLabel.textContent = label ?? STATE_TEXT[s] ?? "";
}
function refreshIdle() {
  if (busy || listening) return;
  if (els.reactor.dataset.state === "loading") return;
  setState(speakingNow ? "speaking" : "idle", settings.wakeWord && !speakingNow ? "Say “Jarvis…” or tap the core" : undefined);
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function render(text) {
  let h = escapeHtml(text);
  h = h.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, l, code) => `<pre><code>${code}</code></pre>`);
  h = h.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  h = h.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  h = h.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  return h;
}

function addMsg(role, text = "", { link } = {}) {
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  if (role === "bot") div.innerHTML = `<span class="tag">Jarvis</span><span class="body"></span>`;
  else div.innerHTML = `<span class="body"></span>`;
  const body = div.querySelector(".body");
  body.innerHTML = render(text);
  if (link) {
    const a = document.createElement("a");
    a.href = link.href; a.target = "_blank"; a.rel = "noopener"; a.textContent = `\n${link.text}`;
    body.appendChild(a);
  }
  els.log.appendChild(div);
  els.log.scrollTop = els.log.scrollHeight;
  document.body.classList.add("chatting");
  return { div, set: (t) => { body.innerHTML = render(t); els.log.scrollTop = els.log.scrollHeight; } };
}

function setPill() {
  if (brain.isLoaded()) {
    const m = brain.MODELS.find((x) => brain.loadedModel()?.startsWith(x.base));
    els.pill.textContent = `AI online · ${m ? m.base.replace(/-Instruct|-it/, "") : "local"}${brain.getMode() === "cpu" ? " · CPU" : ""}`;
    els.pill.className = "pill ok";
  } else if (!canRun()) {
    els.pill.textContent = "Offline core · no GPU";
    els.pill.className = "pill warn";
  } else {
    els.pill.textContent = "Offline core";
    els.pill.className = "pill";
  }
}

function notify(text) {
  try {
    if ("Notification" in window && Notification.permission === "granted") {
      navigator.serviceWorker?.ready
        .then((reg) => reg.showNotification("Jarvis", { body: text, icon: "icons/icon-192.png", vibrate: [300, 100, 300] }))
        .catch(() => new Notification("Jarvis", { body: text }));
    }
  } catch { /* ignore */ }
  addMsg("bot", text);
}
function askNotify() {
  try { if ("Notification" in window && Notification.permission === "default") Notification.requestPermission(); } catch { /* ignore */ }
}

// ---------------- GPU loss recovery ----------------
let lostOnce = false;
// After a GPU reset: 16-bit GPU → 32-bit GPU → CPU engine.
function escalate(why = "") {
  if (brain.getMode() === "gpu" && brain.usingF16()) {
    settings.forceF32 = true; saveSettings(); brain.setForceF32(true);
    return `The phone's GPU reset${shortReason(why)}. Switching to GPU compatibility mode (32-bit) and reloading — a one-time download of the 32-bit model…`;
  }
  if (brain.getMode() === "gpu") {
    settings.engine = "cpu"; saveSettings(); brain.setMode("cpu");
    return `The phone's GPU keeps resetting${shortReason(why)}, so I'm switching to the CPU engine, which doesn't use the GPU at all. This needs a one-time download of the CPU version of the model…`;
  }
  return "The AI engine stopped. Reloading it…";
}
brain.onLost((why) => {
  console.warn("GPU lost:", why);
  lostOnce = true;
  setPill();
  if (busy) return; // the active request handles recovery itself
  addMsg("sys", escalate(why));
  if (settings.autoload && !document.hidden) loadBrain();
});
function shortReason(t) {
  const m = String(t || "").match(/message=([^\n]{3,160})/);
  return m && !/\(none\)/.test(m[1]) ? ` (${m[1].trim()})` : "";
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !brain.isLoaded() && !busy && canRun() && settings.autoload && lostOnce) loadBrain();
});


// ---------------- Speech output ----------------
let speakingNow = false;
voice.onSpeakingChange((on) => { speakingNow = on; refreshIdle(); });
voice.setVoiceOptions({ voiceURI: settings.voiceURI, rate: settings.rate, pitch: settings.pitch });
// During a call Jarvis always speaks, whatever the "speak replies" setting.
let callMode = false;
const speakOn = () => settings.speakReplies || callMode;
const say = (t) => { if (speakOn()) voice.speak(t); };
function waitSpeechDone() {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => (!speakingNow && Date.now() - start > 300) || Date.now() - start > 120000 ? resolve() : setTimeout(check, 150);
    setTimeout(check, 150);
  });
}

// ---------------- Conversation ----------------
function systemPrompt() {
  const now = new Date();
  const memories = store.get("memories", []);
  const notes = store.get("notes", []).slice(-10);
  return [
    "You are J.A.R.V.I.S., a witty, loyal and highly capable personal AI assistant in the style of a refined British butler.",
    `Address the user as "${title()}"${settings.userName ? ` (their name is ${settings.userName})` : ""}.`,
    "You run fully offline on the user's phone. You cannot browse the internet or see real-time data; say so briefly if asked for live info (news, weather, prices) and suggest saying “search for …”.",
    "Keep answers short and conversational (1–4 sentences) unless the user asks for detail, a list, code or a longer text. Your replies are often read aloud, so avoid tables and heavy markdown.",
    `Current local date and time: ${now.toLocaleString([], { dateStyle: "full", timeStyle: "short" })}.`,
    memories.length ? `Things the user asked you to remember:\n- ${memories.join("\n- ")}` : "",
    notes.length ? `User's notes:\n- ${notes.map((n) => n.text).join("\n- ")}` : "",
  ].filter(Boolean).join("\n");
}

function remember(role, content) {
  history.push({ role, content });
  history = history.slice(-40);
  store.set("history", history);
}

function doOpen(url) {
  if (/^(tel|sms|mailto):/.test(url)) { location.href = url; return; }
  const w = window.open(url, "_blank", "noopener");
  if (!w) addMsg("sys", "Tap the link above to open it.");
}

async function handle(text, fromVoice = false) {
  text = text.trim();
  if (!text || busy) return;
  busy = true;
  voice.stopSpeaking();
  addMsg("user", text);
  setState("thinking");
  try {
    const local = await handleLocal(text, {
      settings, saveSettings, title, say, notify, askNotify,
      stopSpeaking: voice.stopSpeaking, calls,
    });
    if (local) {
      if (!local.silent) {
        const link = local.open && !/^(tel|sms|mailto):/.test(local.open) ? { href: local.open, text: "Open link" } : local.link;
        addMsg("bot", local.reply, { link });
        say(local.reply);
        remember("user", text);
        remember("assistant", local.reply);
      }
      if (local.open) doOpen(local.open);
      return;
    }

    if (!brain.isLoaded() && canRun() && settings.autoload && (await brain.isCached(settings.model))) {
      await loadBrain();
    }
    if (!brain.isLoaded()) {
      const reply = canRun()
        ? `My offline skills don't cover that, ${title()}. Open Settings and load the AI brain (a one-time download) and I can answer anything, fully on this phone. Say “help” to see what I can do right now.`
        : `My offline skills don't cover that, ${title()}, but the AI brain isn't loaded. Open ⚙ Settings, choose the CPU engine, and tap Download & load. Say “help” to see what I can do.`;
      addMsg("bot", reply);
      say(reply);
      return;
    }

    const msgs = [
      { role: "system", content: systemPrompt() },
      ...history.slice(-12),
      { role: "user", content: text },
    ];
    let out = "";
    let speaker;
    for (let attempt = 0; ; attempt++) {
      const bubble = addMsg("bot", "");
      bubble.div.classList.add("typing");
      speaker = new voice.SentenceSpeaker(speakOn());
      out = "";
      try {
        out = await brain.chat(msgs, (t) => { out = t; bubble.set(t); speaker.push(t); });
        bubble.div.classList.remove("typing");
        if (!out.trim()) bubble.set("…");
        lostCount = 0;
        break;
      } catch (e) {
        bubble.div.remove();
        if (!e.lost || attempt > 0) throw e;
        lostCount++;
        addMsg("sys", escalate(brain.lastError()));
        await loadBrain();
        if (!brain.isLoaded()) throw new Error("the AI brain couldn't be reloaded");
      }
    }
    speaker.flush(out);
    remember("user", text);
    remember("assistant", out);
  } catch (e) {
    console.error(e);
    if (e.lost || brain.isLostError(e)) {
      brain.forget();
      setPill();
      const big = /3B|2b|1\.5B|1\.7B/i.test(settings.model);
      const why = brain.lastError() ? `\n\nGPU said: ${brain.lastError().slice(0, 200)}` : "";
      addMsg("bot", `The AI brain keeps crashing on this phone's GPU${big ? " — this model is probably too large for it" : ""}. ${big ? "Open ⚙ Settings, choose “Llama 3.2 1B” or “Qwen 2.5 0.5B”, and tap Download & load." : "Close other apps and try again, or pick a smaller model in ⚙ Settings."}${why}`);
    } else {
      addMsg("bot", `I ran into a problem (build ${BUILD}): ${e.message || e}${brain.lastError() ? `\n\nGPU said: ${brain.lastError().slice(0, 200)}` : ""}`);
    }
  } finally {
    busy = false;
    refreshIdle();
  }
}

// ---------------- Model loading ----------------
let brainLoad = null;
function loadBrain() {
  return (brainLoad ??= loadBrainInner().finally(() => { brainLoad = null; }));
}
async function loadBrainInner() {
  if (!canRun()) { addMsg("sys", `${gpu.reason} Switch the AI engine to CPU in ⚙ Settings.`); return; }
  const cached = await brain.isCached(settings.model);
  els.loadBar.hidden = false;
  els.loadModelBtn.disabled = true;
  setState("loading", cached ? "Bringing the AI brain online…" : "Downloading the AI brain (one time only)…");
  try {
    try { await navigator.storage?.persist?.(); } catch { /* ignore */ }
    await brain.load(settings.model, (p, txt) => {
      els.loadFill.style.width = `${Math.round(p * 100)}%`;
      els.loadText.textContent = txt.length > 60 ? `${Math.round(p * 100)}%` : txt || `${Math.round(p * 100)}%`;
    });
    addMsg("sys", "AI brain online. Everything runs on this phone.");
    setPill();
  } catch (e) {
    console.error(e);
    addMsg("sys", `Couldn't load the AI brain: ${e.message || e}. Try a smaller model in Settings.`);
  } finally {
    els.loadBar.hidden = true;
    els.loadModelBtn.disabled = false;
    setState("idle");
    refreshIdle();
    updateStorageNote();
  }
}

// ---------------- Voice input ----------------
async function listenAndHandle() {
  if (!voice.canListen) {
    addMsg("sys", "Voice input isn't supported in this browser — please type instead.");
    return;
  }
  if (listening) { voice.stopListening(); return; }
  voice.stopSpeaking();
  brain.interrupt();
  voice.abortListening();
  listening = true;
  manualListen = true;
  els.mic.classList.add("live");
  setState("listening");
  try {
    const text = await voice.listenOnce({ onInterim: (t) => setState("listening", t ? `“${t}”` : "Listening…") });
    listening = false;
    els.mic.classList.remove("live");
    if (text) await handle(text, true);
  } catch (e) {
    if (e.message === "not-allowed") addMsg("sys", "Microphone access was denied. Enable it in the browser's site settings.");
    else if (e.message === "network") addMsg("sys", "Voice recognition needs a connection on this phone. You can still type.");
    else addMsg("sys", `Voice error: ${e.message}`);
  } finally {
    listening = false;
    manualListen = false;
    els.mic.classList.remove("live");
    refreshIdle();
  }
}

// Wake word: keep listening while the app is open and visible.
let manualListen = false;
let wakeRunning = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function wakeLoop() {
  if (wakeRunning || !voice.canListen) return;
  wakeRunning = true;
  let failures = 0;
  while (settings.wakeWord && !document.hidden) {
    if (busy || manualListen || speakingNow || callMode) { await sleep(400); continue; }
    let heard = "";
    try {
      heard = await voice.listenOnce();
      failures = 0;
    } catch (e) {
      if (e.message === "not-allowed") { settings.wakeWord = false; saveSettings(); els.wakeWord.checked = false; addMsg("sys", "Microphone access denied — wake word disabled."); break; }
      failures++;
      await sleep(Math.min(8000, 800 * failures));
      continue;
    }
    if (!settings.wakeWord || manualListen) continue;
    const m = heard.toLowerCase().match(/\b(jarvis|travis|jarvi)\b[,.!?\s]*(.*)$/);
    if (!m) continue;
    let cmd = m[2].trim();
    if (!cmd) {
      navigator.vibrate?.(40);
      await voice.speak(`Yes, ${title()}?`);
      setState("listening");
      try { cmd = await voice.listenOnce({ onInterim: (t) => setState("listening", `“${t}”`) }); } catch { cmd = ""; }
      refreshIdle();
    }
    if (cmd) await handle(cmd, true);
  }
  wakeRunning = false;
  refreshIdle();
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && settings.wakeWord) wakeLoop(); });

// ---------------- Settings UI ----------------
async function populateModels() {
  els.modelSelect.innerHTML = "";
  for (const m of brain.MODELS) {
    const o = document.createElement("option");
    o.value = m.base;
    o.textContent = m.label + ((await brain.isCached(m.base)) ? "  ✓ downloaded" : "");
    els.modelSelect.appendChild(o);
  }
  els.modelSelect.value = settings.model;
}
function populateVoices() {
  const list = voice.getVoices();
  els.voiceSelect.innerHTML = "";
  if (!list.length) {
    els.voiceSelect.innerHTML = "<option>System default</option>";
    return;
  }
  for (const v of list) {
    const o = document.createElement("option");
    o.value = v.voiceURI;
    o.textContent = `${v.name} (${v.lang})${v.localService ? "" : " · online"}`;
    els.voiceSelect.appendChild(o);
  }
  els.voiceSelect.value = settings.voiceURI || list[0].voiceURI;
}
function updateEngineNote() {
  if (brain.getMode() === "cpu") {
    const t = brain.cpuThreads();
    els.gpuNote.textContent = `CPU engine (llama.cpp) using ${t} thread${t > 1 ? "s" : ""}${t === 1 ? " — start Jarvis with the latest installer for multi-core speed" : ""}. Doesn't use the GPU, so it's the most reliable. Pick a model and download it once.`;
    els.gpuNote.className = "note";
  } else {
    els.gpuNote.textContent = gpu.ok
      ? `GPU engine ready${brain.usingF16() ? " (fast 16-bit mode)" : " (32-bit compatibility mode)"}. Pick a model, then download it once — it's cached for offline use.`
      : `${gpu.reason} Choose the CPU engine instead.`;
    els.gpuNote.className = gpu.ok ? "note" : "note warn";
  }
  els.compat.parentElement.hidden = brain.getMode() === "cpu";
  els.loadModelBtn.disabled = !canRun();
}
async function updateStorageNote() {
  try {
    const est = await navigator.storage?.estimate?.();
    if (est) els.storageNote.textContent = `Using ${(est.usage / 1e9).toFixed(2)} GB of ${(est.quota / 1e9).toFixed(1)} GB available to the app.`;
  } catch { /* ignore */ }
}

function bindSettings() {
  els.settingsBtn.onclick = async () => {
    els.autoload.checked = settings.autoload;
    els.compat.checked = settings.forceF32;
    els.engine.value = brain.getMode();
    els.rate.value = settings.rate;
    els.pitch.value = settings.pitch;
    els.speakReplies.checked = settings.speakReplies;
    els.wakeWord.checked = settings.wakeWord;
    els.userName.value = settings.userName;
    els.userTitle.value = settings.userTitle;
    updateEngineNote();
    $("build-note").textContent = `Jarvis build ${BUILD} · ${brain.getMode().toUpperCase()} engine`;
    populateVoices();
    updateStorageNote();
    els.settings.showModal();
    populateModels();
  };
  els.modelSelect.onchange = () => { settings.model = els.modelSelect.value; saveSettings(); };
  els.loadModelBtn.onclick = () => { els.settings.close(); loadBrain(); };
  els.deleteModelBtn.onclick = async () => {
    if (!confirm("Delete this model from the phone? You can download it again later.")) return;
    await brain.deleteModel(settings.model);
    setPill();
    populateModels();
    updateStorageNote();
  };
  els.autoload.onchange = () => { settings.autoload = els.autoload.checked; saveSettings(); };
  els.engine.onchange = async () => {
    settings.engine = els.engine.value; saveSettings();
    await brain.unload(); brain.setMode(settings.engine);
    setPill(); updateEngineNote(); populateModels();
  };
  els.compat.onchange = async () => {
    settings.forceF32 = els.compat.checked; saveSettings(); brain.setForceF32(settings.forceF32);
    await brain.unload(); setPill(); populateModels();
  };
  els.voiceSelect.onchange = () => { settings.voiceURI = els.voiceSelect.value; saveSettings(); voice.setVoiceOptions({ voiceURI: settings.voiceURI }); };
  els.rate.oninput = () => { settings.rate = +els.rate.value; saveSettings(); voice.setVoiceOptions({ rate: settings.rate }); };
  els.pitch.oninput = () => { settings.pitch = +els.pitch.value; saveSettings(); voice.setVoiceOptions({ pitch: settings.pitch }); };
  els.speakReplies.onchange = () => { settings.speakReplies = els.speakReplies.checked; saveSettings(); if (!settings.speakReplies) voice.stopSpeaking(); };
  els.wakeWord.onchange = () => {
    settings.wakeWord = els.wakeWord.checked; saveSettings();
    if (settings.wakeWord) wakeLoop(); else voice.abortListening();
    refreshIdle();
  };
  els.testVoice.onclick = () => voice.speak(`Good day, ${title()}. J.A.R.V.I.S. at your service.`);
  els.userName.onchange = () => { settings.userName = els.userName.value.trim(); saveSettings(); };
  els.userTitle.onchange = () => { settings.userTitle = els.userTitle.value.trim() || "sir"; saveSettings(); };
  els.clearChat.onclick = () => { history = []; store.set("history", []); els.log.innerHTML = ""; document.body.classList.remove("chatting"); welcome(); els.settings.close(); };
  els.clearAll.onclick = () => {
    if (!confirm("Erase all chat history, notes, memories and settings? (Downloaded models are kept.)")) return;
    store.clearAll();
    location.reload();
  };
  els.settings.addEventListener("click", (e) => { if (e.target === els.settings) els.settings.close(); });
}

// ---------------- Install (PWA) ----------------
let installEvt = null;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; els.installBtn.hidden = false; });
els.installBtn.onclick = async () => {
  if (!installEvt) return;
  installEvt.prompt();
  await installEvt.userChoice;
  installEvt = null;
  els.installBtn.hidden = true;
};
window.addEventListener("appinstalled", () => addMsg("sys", "Jarvis is installed. Open it from your home screen any time."));

// ---------------- Boot ----------------
function welcome() {
  const h = new Date().getHours();
  const part = h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  addMsg("bot", `${part}, ${title()}. J.A.R.V.I.S. online. How can I help?`);
  const chips = document.createElement("div");
  chips.className = "chips";
  for (const c of ["What can you do?", "What time is it?", "Battery status", "Set a timer for 5 minutes", "Tell me a joke"]) {
    const b = document.createElement("button");
    b.className = "chip"; b.type = "button"; b.textContent = c;
    b.onclick = () => handle(c);
    chips.appendChild(b);
  }
  els.log.appendChild(chips);
}

function restoreHistory() {
  for (const m of history.slice(-20)) addMsg(m.role === "user" ? "user" : "bot", m.content);
}

// If the server has a newer build than the code running, drop the stale cache.
async function checkForUpdate() {
  try {
    const r = await fetch(`version.json?t=${Date.now()}`, { cache: "no-store" });
    const { build } = await r.json();
    if (build > BUILD) {
      // Guard against a reload loop if the server's files are mismatched.
      let tried = false;
      try { tried = sessionStorage.getItem("jarvis:reset") === String(build); sessionStorage.setItem("jarvis:reset", String(build)); } catch { /* ignore */ }
      if (!tried) location.replace("reset.html");
    }
  } catch { /* offline or server not running: keep the cached copy */ }
}

async function boot() {
  checkForUpdate();
  calls.bindScreen();
  calls.init({
    title, addMsg, waitSpeechDone,
    converse: (text) => handle(text, true),
    stopAll: () => { voice.stopSpeaking(); voice.abortListening(); brain.interrupt(); },
    setCallMode: (on) => { callMode = on; if (on) voice.abortListening(); refreshIdle(); },
  });
  calls.status();
  bindSettings();
  els.composer.addEventListener("submit", (e) => {
    e.preventDefault();
    const t = els.input.value;
    els.input.value = "";
    els.input.blur();
    handle(t);
  });
  els.mic.onclick = listenAndHandle;
  els.reactor.onclick = () => {
    if (speakingNow) { voice.stopSpeaking(); brain.interrupt(); return; }
    if (busy) { brain.interrupt(); return; }
    listenAndHandle();
  };

  if (history.length) restoreHistory(); else welcome();

  gpu = await brain.gpuInfo();
  // Qualcomm (Adreno) GPUs reset under WebLLM in Chrome, so default those to CPU.
  if (!settings.engine) { settings.engine = gpu.ok && gpu.vendor !== "qualcomm" ? "gpu" : "cpu"; saveSettings(); }
  brain.setMode(settings.engine);
  setPill();
  refreshIdle();

  if ("serviceWorker" in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener("controllerchange", () => { if (hadController) location.reload(); });
    navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW", e));
  }

  if (canRun() && settings.autoload && (await brain.isCached(settings.model))) loadBrain();
  else if (!history.length) addMsg("sys", "Tip: open ⚙ Settings → “Download & load” to give me a full AI brain that runs offline.");

  if (settings.wakeWord) wakeLoop();
  else if (new URLSearchParams(location.search).has("listen")) listenAndHandle();
}

boot();
