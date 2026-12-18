#!/usr/bin/env python3
"""cdp.py — pilote Chrome via le protocole DevTools. Sert à VOIR et MESURER les visus.

Aucune dépendance au-delà de `websocket-client` (déjà installé) : pas de Playwright, pas de node.

    from cdp import Chrome
    with Chrome(1500, 900) as c:
        c.goto("http://127.0.0.1:8010/")
        c.wait_for("window.__p8 && document.getElementById('loader').classList.contains('done')")
        c.shot("/tmp/a.png")
        print(c.js("window.__p8.S.model"))
        print(c.console)                 # erreurs / warnings captés depuis le début

Utilisé par qa.py et check_fx.py, et à la main pour itérer.
Chrome headless « new » : WebGL2 et Web Audio fonctionnent, autoplay autorisé.
"""

import base64, json, os, shutil, subprocess, tempfile, time, urllib.request
import websocket

CANDIDATES = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
]


def find_chrome():
    for n in ("google-chrome", "chromium", "chromium-browser"):
        p = shutil.which(n)
        if p:
            return p
    for p in CANDIDATES:
        if os.path.exists(p):
            return p
    raise SystemExit("Chrome introuvable")


class Chrome:
    def __init__(self, width=1500, height=900, headless=True, port=9333, dpr=1, extra=()):
        self.w, self.h, self.port = width, height, port
        self.tmp = tempfile.mkdtemp(prefix="p8cdp_")
        args = [
            find_chrome(),
            f"--remote-debugging-port={port}",
            f"--user-data-dir={self.tmp}",
            f"--window-size={width},{height}",
            "--no-first-run",
            "--no-default-browser-check",
            "--autoplay-policy=no-user-gesture-required",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--force-device-scale-factor=%s" % dpr,
            "--mute-audio",
            "--enable-unsafe-swiftshader",
            "--remote-allow-origins=*",
            *extra,
        ]
        if headless:
            args.append("--headless=new")
        self.proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.console, self._id, self._events = [], 0, []
        for _ in range(100):
            try:
                tabs = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json", timeout=1))
                page = next(t for t in tabs if t["type"] == "page")
                break
            except Exception:
                time.sleep(0.15)
        else:
            raise RuntimeError("Chrome n'a pas démarré")
        try:
            self.ws = websocket.create_connection(page["webSocketDebuggerUrl"], max_size=None, timeout=60)
        except Exception:
            self.proc.terminate()
            raise
        for m in ("Page.enable", "Runtime.enable", "Log.enable"):
            self.send(m)
        self.send("Emulation.setDeviceMetricsOverride", width=width, height=height, deviceScaleFactor=dpr, mobile=False)

    # ── protocole ────────────────────────────────────────────────────────────
    def send(self, method, **params):
        self._id += 1
        mid = self._id
        self.ws.send(json.dumps({"id": mid, "method": method, "params": params}))
        while True:
            msg = json.loads(self.ws.recv())
            if msg.get("id") == mid:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})
            self._on_event(msg)

    def _on_event(self, msg):
        m, p = msg.get("method"), msg.get("params", {})
        if m == "Runtime.consoleAPICalled":
            txt = " ".join(str(a.get("value", a.get("description", ""))) for a in p.get("args", []))
            self.console.append((p.get("type"), txt))
        elif m == "Runtime.exceptionThrown":
            d = p.get("exceptionDetails", {})
            self.console.append(
                (
                    "exception",
                    (d.get("exception", {}).get("description") or d.get("text", "")) + f" @ line {d.get('lineNumber')}",
                )
            )
        elif m == "Log.entryAdded":
            e = p.get("entry", {})
            if e.get("level") in ("error", "warning"):
                self.console.append((e["level"], e.get("text", "") + " " + e.get("url", "")))

    def pump(self, seconds=0.1):
        """laisse arriver les événements (console…) pendant `seconds`"""
        end = time.time() + seconds
        self.ws.settimeout(0.05)
        try:
            while time.time() < end:
                try:
                    self._on_event(json.loads(self.ws.recv()))
                except websocket.WebSocketTimeoutException:
                    pass
        finally:
            self.ws.settimeout(60)

    # ── actions ──────────────────────────────────────────────────────────────
    def goto(self, url, wait=0.5):
        self.send("Page.navigate", url=url)
        self.pump(wait)

    def js(self, expr, await_promise=False):
        r = self.send("Runtime.evaluate", expression=expr, returnByValue=True, awaitPromise=await_promise)
        if "exceptionDetails" in r:
            d = r["exceptionDetails"]
            raise RuntimeError("JS: " + (d.get("exception", {}).get("description") or d.get("text", "")))
        return r["result"].get("value")

    def wait_for(self, expr, timeout=60, every=0.25):
        t0 = time.time()
        while time.time() - t0 < timeout:
            try:
                if self.js(f"!!({expr})"):
                    return True
            except RuntimeError:
                pass
            self.pump(every)
        raise TimeoutError(expr)

    def shot(self, path, clip=None, scale=1):
        p = {"format": "png", "captureBeyondViewport": False}
        if clip:
            p["clip"] = {"x": clip[0], "y": clip[1], "width": clip[2], "height": clip[3], "scale": scale}
        data = self.send("Page.captureScreenshot", **p)["data"]
        with open(path, "wb") as f:
            f.write(base64.b64decode(data))
        # Une requête réseau lancée dans la foulée d'une capture (surtout à DPR 2, rendu logiciel) est annulée par Chrome
        # (net::ERR_ABORTED, « Failed to fetch ») : on laisse la page se rétablir. Sans ça, qa.py échouait à tort sur
        # « clic sur un exemple » alors que le même clic fonctionne sans capture avant.
        self.pump(0.3)
        return path

    def mouse(self, kind, x, y, button="none", buttons=0, mods=0, click_count=0, delta=None):
        p = dict(type=kind, x=x, y=y, button=button, buttons=buttons, modifiers=mods, clickCount=click_count)
        if delta:
            p["deltaX"], p["deltaY"] = delta
        self.send("Input.dispatchMouseEvent", **p)

    def move(self, x, y):
        self.mouse("mouseMoved", x, y)

    def click(self, x, y):
        self.mouse("mouseMoved", x, y)
        self.mouse("mousePressed", x, y, "left", 1, 0, 1)
        self.mouse("mouseReleased", x, y, "left", 0, 0, 1)

    def drag(self, pts, hold=0.0, mods=0):
        x, y = pts[0]
        self.mouse("mouseMoved", x, y)
        self.mouse("mousePressed", x, y, "left", 1, mods, 1)
        for x, y in pts[1:]:
            self.mouse("mouseMoved", x, y, "left", 1, mods)
            if hold:
                self.pump(hold)
        self.mouse("mouseReleased", x, y, "left", 0, mods, 1)

    def wheel(self, x, y, dy):
        self.mouse("mouseWheel", x, y, delta=(0, dy))

    def key(self, k, text=None):
        self.send("Input.dispatchKeyEvent", type="keyDown", key=k, text=text or (k if len(k) == 1 else ""))
        self.send("Input.dispatchKeyEvent", type="keyUp", key=k)

    def set_files(self, selector, paths):
        """remplit un <input type=file> avec des fichiers locaux (déclenche `change`)"""
        root = self.send("DOM.getDocument")["root"]["nodeId"]
        nid = self.send("DOM.querySelector", nodeId=root, selector=selector)["nodeId"]
        self.send("DOM.setFileInputFiles", files=list(paths), nodeId=nid)

    def fps(self, seconds=2.0):
        """images/s réellement rendues + pire intervalle (ms) pendant `seconds`"""
        return self.js(
            """new Promise(res=>{const t=[];let last=performance.now(),end=last+%d;
          (function f(n){t.push(n-last);last=n;if(n<end)requestAnimationFrame(f);else{
            const s=t.slice(2).sort((a,b)=>a-b);res({fps:Math.round(1000/(s.reduce((a,b)=>a+b,0)/s.length)),p95:+s[Math.floor(s.length*.95)].toFixed(1),max:+s[s.length-1].toFixed(1),frames:s.length})}})(performance.now())})"""
            % int(seconds * 1000),
            await_promise=True,
        )

    def close(self):
        try:
            self.ws.close()
        except Exception:
            pass
        self.proc.terminate()
        try:
            self.proc.wait(5)
        except Exception:
            self.proc.kill()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()
