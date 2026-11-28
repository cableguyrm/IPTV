#!/usr/bin/env python3
"""Jarvis local server (Termux).

- Serves the app on localhost with cross-origin isolation headers
  (COOP/COEP let the CPU engine use all CPU cores).
- Schedules "calls": at the set time it rings the phone through Termux:API
  (notification with Answer/Decline, ringtone, vibration) even when Chrome
  is closed. Calls are stored in ~/.jarvis/calls.json.
"""
import functools, http.server, json, math, os, shutil, struct, subprocess, sys, threading, time, uuid, wave

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(os.path.expanduser("~"), ".jarvis")
CALLS_FILE = os.path.join(DATA, "calls.json")
RING_FILE = os.path.join(DATA, "ring.wav")
RING_SECONDS = int(os.environ.get("JARVIS_RING_SECONDS", 45))  # how long a call rings before it's "missed"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
NOTIF_ID = "jarvis-call"

lock = threading.Lock()
calls = []                 # [{id, at, message, status: scheduled|ringing|answered|missed|declined}]
wake = threading.Event()


# ---------------- storage ----------------
def load_calls():
    global calls
    try:
        with open(CALLS_FILE) as f:
            calls = json.load(f)
    except (OSError, ValueError):
        calls = []
    # A call that was ringing when the server stopped counts as missed.
    for c in calls:
        if c.get("status") == "ringing":
            c["status"] = "missed"


def save_calls():
    os.makedirs(DATA, exist_ok=True)
    tmp = CALLS_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(calls, f)
    os.replace(tmp, CALLS_FILE)


def public(c):
    return {k: c[k] for k in ("id", "at", "message", "status")}


# ---------------- Termux:API helpers ----------------
def has_termux_api():
    return shutil.which("termux-notification") is not None


def run(*args, timeout=10):
    """Run a Termux:API command without a shell (user text is never shell-parsed)."""
    try:
        subprocess.run(list(args), timeout=timeout, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        pass


def make_ringtone():
    """Generate a short two-tone chime (so no audio file needs to be downloaded)."""
    if os.path.exists(RING_FILE):
        return
    os.makedirs(DATA, exist_ok=True)
    rate = 22050
    frames = bytearray()

    def tone(freqs, dur, vol=0.35):
        n = int(rate * dur)
        for i in range(n):
            env = min(1.0, i / (rate * 0.02), (n - i) / (rate * 0.08))
            v = sum(math.sin(2 * math.pi * f * i / rate) for f in freqs) / len(freqs)
            frames.extend(struct.pack("<h", int(v * env * vol * 32767)))

    for _ in range(2):
        tone([880, 1320], 0.18); tone([0.0001], 0.06, 0)
        tone([1175, 1760], 0.18); tone([0.0001], 0.06, 0)
        tone([1568, 2350], 0.32); tone([0.0001], 0.5, 0)
    tone([0.0001], 1.2, 0)
    with wave.open(RING_FILE, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(bytes(frames))


def call_url(cid):
    return f"http://localhost:{PORT}/?call={cid}"


def ring(c):
    """Ring until answered/declined or RING_SECONDS pass."""
    cid = c["id"]
    if has_termux_api():
        url = call_url(cid)
        run("termux-notification", "--id", NOTIF_ID, "--title", "J.A.R.V.I.S. is calling",
            "--content", c["message"] or "Incoming call", "--priority", "max", "--ongoing",
            "--vibrate", "600,400,600", "--led-color", "38d6ff",
            "--action", f"termux-open-url {url}",
            "--button1", "Answer", "--button1-action", f"termux-open-url {url}",
            "--button2", "Decline", "--button2-action",
            f"curl -s -X POST -H 'X-Jarvis: 1' http://localhost:{PORT}/api/calls/{cid}/decline")
        run("termux-open-url", url)  # Android may block this from the background; the notification still works
    end = time.time() + RING_SECONDS
    while time.time() < end:
        with lock:
            status = c["status"]
        if status != "ringing":
            break
        if has_termux_api():
            run("termux-media-player", "play", RING_FILE, timeout=5)
            run("termux-vibrate", "-f", "-d", "700", timeout=5)
        time.sleep(4.5)
    if has_termux_api():
        run("termux-media-player", "stop", timeout=5)
        run("termux-notification-remove", NOTIF_ID, timeout=5)
    with lock:
        if c["status"] == "ringing":
            c["status"] = "missed"
            save_calls()
            missed = True
        else:
            missed = False
    if missed and has_termux_api():
        run("termux-notification", "--id", f"jarvis-missed-{cid}", "--title", "Missed call from J.A.R.V.I.S.",
            "--content", c["message"] or "Tap to open Jarvis", "--action", f"termux-open-url http://localhost:{PORT}/")


def scheduler():
    while True:
        now = time.time() * 1000
        due = None
        with lock:
            pending = [c for c in calls if c["status"] == "scheduled"]
            for c in pending:
                if c["at"] <= now:
                    c["status"] = "ringing"
                    due = c
                    break
            if due:
                save_calls()
            nxt = min((c["at"] for c in pending if c is not due), default=None)
        if due:
            threading.Thread(target=ring, args=(due,), daemon=True).start()
            continue
        timeout = 30 if nxt is None else max(0.2, min(30, (nxt - now) / 1000))
        wake.wait(timeout)
        wake.clear()


# ---------------- HTTP ----------------
class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".wasm": "application/wasm", ".js": "text/javascript",
                      ".webmanifest": "application/manifest+json"}

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, *args):
        pass

    # Only the Jarvis page itself may use the API: it must send a custom header
    # (which other websites can't do without a CORS preflight we never allow)
    # and, if the browser sends an Origin, it must be this server.
    def api_allowed(self):
        if self.headers.get("X-Jarvis") != "1":
            return False
        origin = self.headers.get("Origin")
        return origin in (None, f"http://localhost:{PORT}", f"http://127.0.0.1:{PORT}")

    def send_json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        n = min(int(self.headers.get("Content-Length") or 0), 10_000)
        try:
            return json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return {}

    def do_GET(self):
        if not self.path.startswith("/api/"):
            return super().do_GET()
        if not self.api_allowed():
            return self.send_json({"error": "forbidden"}, 403)
        if self.path == "/api/status":
            return self.send_json({"ok": True, "termuxApi": has_termux_api()})
        if self.path == "/api/calls":
            with lock:
                items = [public(c) for c in calls if c["status"] in ("scheduled", "ringing")]
            return self.send_json({"calls": sorted(items, key=lambda c: c["at"])})
        if self.path.startswith("/api/calls/"):
            cid = self.path.split("/")[3]
            with lock:
                c = next((c for c in calls if c["id"] == cid), None)
            return self.send_json(public(c) if c else {"error": "not found"}, 200 if c else 404)
        self.send_json({"error": "not found"}, 404)

    def do_POST(self):
        if not self.path.startswith("/api/") or not self.api_allowed():
            return self.send_json({"error": "forbidden"}, 403)
        parts = self.path.strip("/").split("/")  # api, calls, [id, action]
        if parts == ["api", "calls"]:
            body = self.read_json()
            try:
                at = float(body["at"])
            except (KeyError, TypeError, ValueError):
                return self.send_json({"error": "bad time"}, 400)
            c = {"id": uuid.uuid4().hex[:12], "at": at, "message": str(body.get("message", ""))[:300], "status": "scheduled"}
            with lock:
                calls.append(c)
                # keep the file small: drop finished calls older than a week
                cutoff = time.time() * 1000 - 7 * 86400 * 1000
                calls[:] = [x for x in calls if x["status"] in ("scheduled", "ringing") or x["at"] > cutoff]
                save_calls()
            wake.set()
            return self.send_json(public(c))
        if len(parts) == 4 and parts[:2] == ["api", "calls"] and parts[3] in ("answer", "decline", "cancel"):
            cid, action = parts[2], parts[3]
            with lock:
                c = next((c for c in calls if c["id"] == cid), None)
                if not c:
                    return self.send_json({"error": "not found"}, 404)
                if action == "cancel" and c["status"] == "scheduled":
                    c["status"] = "cancelled"
                elif action in ("answer", "decline") and c["status"] in ("ringing", "missed", "scheduled"):
                    c["status"] = "answered" if action == "answer" else "declined"
                save_calls()
            wake.set()
            return self.send_json(public(c))
        if parts == ["api", "calls", "cancel-all"]:
            with lock:
                n = 0
                for c in calls:
                    if c["status"] == "scheduled":
                        c["status"] = "cancelled"; n += 1
                save_calls()
            return self.send_json({"cancelled": n})
        self.send_json({"error": "not found"}, 404)


def main():
    load_calls()
    try:
        make_ringtone()
    except OSError:
        pass
    threading.Thread(target=scheduler, daemon=True).start()
    handler = functools.partial(Handler, directory=ROOT)
    note = "" if has_termux_api() else "  (install Termux:API to let Jarvis ring you when Chrome is closed)"
    print(f"Jarvis running at http://localhost:{PORT}  (keep Termux open, Ctrl+C to stop){note}")
    http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler).serve_forever()


if __name__ == "__main__":
    main()
