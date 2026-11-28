// Pure helpers for scheduling calls (no browser APIs, so they can be unit-tested).

// ---------------- Time parsing ----------------
const NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, "forty-five": 45, fifty: 50, sixty: 60, ninety: 90 };
const UNIT = { s: 1e3, sec: 1e3, secs: 1e3, second: 1e3, seconds: 1e3, m: 6e4, min: 6e4, mins: 6e4, minute: 6e4, minutes: 6e4, h: 36e5, hr: 36e5, hrs: 36e5, hour: 36e5, hours: 36e5 };
const NUM_RE = "(\\d+(?:\\.\\d+)?|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|forty-five|fifty|sixty|ninety)";
const CLOCK_RE = /\b(?:at|for|by)\s+(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?\s?m\.?|p\.?\s?m\.?|o'?clock)?(?=\W|$)|\b(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?\s?m\.?|p\.?\s?m\.?)(?=\W|$)/;

const toNum = (s) => (s in NUM ? NUM[s] : parseFloat(s));

// Returns { at: epoch ms, rest: text with the time removed } or null.
export function parseWhen(text, now = new Date()) {
  let t = ` ${text.toLowerCase()} `;
  // Relative: "in 20 minutes", "in an hour and a half"
  if (/\bin\b/.test(t)) {
    let ms = 0;
    t = t.replace(/\b(in\s+)?half an hour\b/, () => { ms += 18e5; return " "; });
    t = t.replace(new RegExp(`\\b(in\\s+)?${NUM_RE}\\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\\b(\\s+and\\s+a\\s+half)?`, "g"), (all, _in, n, u, half) => {
      ms += toNum(n) * UNIT[u] + (half ? UNIT[u] / 2 : 0); return " ";
    });
    if (ms > 0) return { at: now.getTime() + ms, rest: t.replace(/\s+/g, " ").trim() };
  }
  // Absolute: "at 7", "at 7:30 pm", "6am", "at noon", optional "tomorrow"/"tonight"
  let h = null, min = 0, ampm = "";
  const special = t.match(/\b(?:at\s+)?(noon|midday|midnight)\b/);
  if (special) {
    h = special[1] === "midnight" ? 0 : 12;
    t = t.replace(special[0], " ");
  } else {
    const m = t.match(CLOCK_RE);
    if (!m) return null;
    h = +(m[1] ?? m[4]); min = +(m[2] ?? m[5] ?? 0); ampm = (m[3] ?? m[6] ?? "").replace(/[\s.]/g, "");
    t = t.replace(m[0], " ");
    if (h > 23 || min > 59) return null;
  }
  const tomorrow = /\btomorrow\b/.test(t);
  const evening = /\b(tonight|this evening|in the evening|this afternoon|in the afternoon)\b/.test(t);
  const morning = /\b(in the morning|this morning)\b/.test(t);
  t = t.replace(/\b(tomorrow|tonight|this evening|in the evening|this afternoon|in the afternoon|in the morning|this morning|today)\b/g, " ");
  if (ampm === "pm" && h < 12) h += 12;
  if (ampm === "am" && h === 12) h = 0;
  const d = new Date(now);
  d.setSeconds(0, 0);
  if (tomorrow) d.setDate(d.getDate() + 1);
  if (!ampm || ampm.startsWith("o")) {
    if (evening && h < 12) h += 12;
    d.setHours(h, min);
    // "at 5" said at 3pm means 5pm, not 5am tomorrow
    if (!tomorrow && !morning && !evening && h < 12 && d <= now) {
      const pm = new Date(d); pm.setHours(h + 12);
      if (pm > now) d.setHours(h + 12);
    }
  } else {
    d.setHours(h, min);
  }
  if (!tomorrow && d <= now) d.setDate(d.getDate() + 1);
  return { at: d.getTime(), rest: t.replace(/\s+/g, " ").trim() };
}

// "call me at 7 about the gym" -> "the gym"
export function extractMessage(rest) {
  const r = rest.replace(/^(please\s+)?(call|ring|phone|wake)\s+(me\s+)?(up\s+)?/, "").trim();
  const m = r.match(/(?:^|\s)(?:to remind me(?: to| about| that)?|remind me(?: to| about| that)?|about|regarding|to tell me(?: that| about)?|and tell me(?: that| about)?|saying|and say|to)\s+(.+)$/);
  return (m ? m[1] : "").replace(/^to\s+/, "").replace(/[.!?]+$/, "").trim();
}

export function describeTime(at, now = new Date()) {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 864e5);
  const mins = Math.round((at - now.getTime()) / 6e4);
  if (at - now.getTime() < 45000) return "right now";
  if (mins < 60 && days === 0) return `in ${mins <= 1 ? "a minute" : `${mins} minutes`} (${time})`;
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  return `${d.toLocaleDateString([], { weekday: "long" })} at ${time}`;
}

