#!/usr/bin/env python3
"""check_server.py — le serveur unique (« / » Embeddings, « /predict » Predict) fait ce qu'il affirme.

    ./lancer.sh                                       # ou un serveur de test
    source ~/.venvs/p8_local/bin/activate             # soundfile : pour fabriquer des FLAC / OGG de test
    python3 tools/check_server.py                     # http://127.0.0.1:8010
    python3 tools/check_server.py --url http://127.0.0.1:7961

Chaque contrôle correspond à un défaut réel déjà rencontré :
  routes     les deux pages, les fichiers du visualiseur, et PAS un octet hors de embeddings_viewer/
  modèle     même son → même réponse, y compris au-delà de 10 s et à un autre volume
  export     le CSV de « My sounds »
  accès      POST d'une autre origine et Host détourné (DNS rebinding) refusés ; même origine acceptée
  formats    WAV, FLAC, OGG décodés en mémoire ; M4A refusé avec un message, pas un plantage
  banque     /embed rend 9984 nombres, /project rend une carte 2-D
"""

import argparse, http.client, io, json, sys, urllib.parse, urllib.request, uuid

ap = argparse.ArgumentParser()
ap.add_argument("--url", default="http://127.0.0.1:8010")
a = ap.parse_args()
U = urllib.parse.urlparse(a.url)
HOST, PORT = U.hostname, U.port or 80
bad = []


def ok(name, cond, detail=""):
    print(("  ✓ " if cond else "  ✗ ") + name + (f"  {detail}" if detail else ""))
    if not cond:
        bad.append(name)


def raw(method, path, body=None, headers=None):
    """requête brute (urllib normalise « .. » et refuse de forger Host : http.client ne le fait pas)"""
    c = http.client.HTTPConnection(HOST, PORT, timeout=60)
    c.request(method, path, body=body, headers=headers or {})
    r = c.getresponse()
    data = r.read()
    c.close()
    return r.status, data, dict(r.getheaders())


def post_json(path, obj, headers=None):
    return raw("POST", path, json.dumps(obj).encode(), {"Content-Type": "application/json", **(headers or {})})


def multipart(name, data, field="audio"):
    b = uuid.uuid4().hex
    body = (
        (
            f'--{b}\r\nContent-Disposition: form-data; name="{field}"; filename="{name}"\r\nContent-Type: application/octet-stream\r\n\r\n'
        ).encode()
        + data
        + f"\r\n--{b}--\r\n".encode()
    )
    return body, {"Content-Type": f"multipart/form-data; boundary={b}"}


def upload(path, name, data, headers=None):
    body, h = multipart(name, data)
    return raw("POST", path, body, {**h, **(headers or {})})


try:
    st, body, _ = raw("GET", "/models")
    models = json.loads(body)
    current = models["current"]
except Exception as e:
    print(f"✗ serveur injoignable sur {a.url} ({e})")
    sys.exit(2)

# un son de test : un WAV d'AAD s'il est là, sinon une sinusoïde de 2 s
import pathlib, math, struct, wave

wav_path = next(
    iter(
        sorted(
            (
                pathlib.Path(__file__).resolve().parent.parent
                / "embeddings_viewer/datasets/ADD_DataBase/resampled_48000"
            ).glob("*.wav")
        )
    ),
    None,
)
if wav_path:
    WAV = wav_path.read_bytes()
else:
    buf = io.BytesIO()
    w = wave.open(buf, "wb")
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(48000)
    w.writeframes(b"".join(struct.pack("<h", int(8000 * math.sin(i / 20))) for i in range(96000)))
    w.close()
    WAV = buf.getvalue()

print(f"== Routes  {a.url}")
st, b, h = raw("GET", "/")
ok("GET / → le visualiseur", st == 200 and b"Affective Meter" in b)
import re

ver = re.findall(rb'src="/v/(\d+)/js/main.js"', raw("GET", "/")[1])
ok(
    "GET / → CSS/JS sous une URL à empreinte (/v/<n>/…) : jamais périmés dans le cache",
    len(ver) == 1 and raw("GET", "/")[2].get("Cache-Control") == "no-cache",
    str(ver),
)
st, b, h = raw("GET", f"/v/{ver[0].decode() if ver else 0}/js/data.js")
ok("…et ces URLs servent le fichier (le Worker est relatif au module)", st == 200 and b"import.meta.url" in b)
st, b, h = raw("GET", "/predict")
ok("GET /predict → plus de page de prédiction", st == 404, f"HTTP {st}")
st, b, h = raw("GET", "/js/main.js")
ok(
    "GET /js/main.js → du JavaScript",
    st == 200 and "javascript" in h.get("Content-Type", ""),
    h.get("Content-Type", ""),
)
st, b, h = raw("GET", "/css/fx.css")
ok("les effets d'écoute : fx.css servi", st == 200 and b".fxbox" in b)
st, b, h = raw("GET", "/fonts/helv-reg.woff2")
ok("police du visualiseur servie", st == 200 and len(b) > 1000)
for p in (
    "/../clem_app/server_local.py",
    "/%2e%2e/clem_app/server_local.py",
    "/clem_app/server_local.py",
    "/..%2fclem_app%2fserver_local.py",
):
    st, b, _ = raw("GET", p)
    ok(f"rien hors de embeddings_viewer/ : {p}", st == 404 and b"flask" not in b.lower(), f"HTTP {st}")

print("== Modèle")
ok("un seul modèle", models["models"] == ["affective-meter"] and current == "affective-meter", str(models))
st, b, _ = upload("/predict", "1.wav", WAV)
d = json.loads(b) if st == 200 else {}
ok(
    "/predict → valence et arousal dans [-1, 1]",
    st == 200 and all(-1 <= d.get(k, 9) <= 1 for k in ("valence", "arousal")),
    f"V={d.get('valence', 0):+.3f} A={d.get('arousal', 0):+.3f}" if d else b.decode()[:80],
)
st2, b2, _ = upload("/predict", "1.wav", WAV)
ok("même son, même prédiction", st2 == 200 and json.loads(b2)["valence"] == d["valence"])
try:
    import soundfile as sf, numpy as np

    x, sr = sf.read(io.BytesIO(WAV), always_2d=True)
    x = x.mean(1)  # les originaux d'AAD sont stéréo

    def va(sig):
        buf = io.BytesIO()
        sf.write(buf, sig, sr, format="WAV", subtype="FLOAT")
        r = json.loads(upload("/predict", "t.wav", buf.getvalue())[1])
        return np.array([r["valence"], r["arousal"]])

    long = np.concatenate([x, x[::-1], np.random.RandomState(0).randn(len(x)) * 0.05] * 2)
    r1, r2, r3 = va(long), va(long), va(long)
    ok(
        f"son de {len(long) / sr:.0f} s : trois analyses identiques (pas de passage tiré au hasard)",
        np.allclose(r1, r2) and np.allclose(r1, r3),
        str(r1.round(3)),
    )
    loud, quiet = va(x), va(x * 0.1)
    ok(
        "le même son 20 dB moins fort → même prédiction",
        np.abs(loud - quiet).max() < 0.02,
        f"écart {np.abs(loud - quiet).max():.4f}",
    )
except ImportError:
    print("  (soundfile absent : tests de durée et de volume ignorés — lancer avec le venv)")

print("== Export CSV")
import csv, os

st, b, _ = post_json("/export_csv", {"rows": [['a, "b" é.wav', 0.5, -0.25], ["c.wav", 0, 1]]})
r = json.loads(b)
f = os.path.expanduser(r.get("path", ""))
got = list(csv.reader(open(f, encoding="utf-8-sig"))) if st == 200 and os.path.exists(f) else []
ok(
    "/export_csv écrit name, valence, arousal",
    got == [["name", "valence", "arousal"], ['a, "b" é.wav', "0.5000", "-0.2500"], ["c.wav", "0.0000", "1.0000"]],
    str(got)[:120],
)
if got:
    os.remove(f)
ok("/export_csv sans lignes → 400", post_json("/export_csv", {"rows": []})[0] == 400)

print("== Accès")
own = f"http://{HOST}:{PORT}"
st, b, _ = post_json("/export_csv", {"rows": [["x", 0, 0]]}, {"Origin": "http://evil.example"})
ok("POST d'une autre origine → 403", st == 403, b.decode()[:70])
st, b, _ = upload("/embed", "1.wav", WAV, {"Origin": "http://evil.example"})
ok("POST multipart d'une autre origine (sans preflight) → 403", st == 403)
st, b, _ = upload("/embed", "1.wav", WAV, {"Origin": own})
ok("POST de la même origine → 200", st == 200)
st, b, h = raw(
    "OPTIONS", "/export_csv", headers={"Origin": "http://evil.example", "Access-Control-Request-Method": "POST"}
)
ok(
    "aucun en-tête CORS accordé",
    not any(k.lower().startswith("access-control") for k in h),
    str([k for k in h if k.lower().startswith("access-control")]),
)
st, b, _ = raw("GET", "/models", headers={"Host": f"evil.example:{PORT}"})
ok("Host détourné (DNS rebinding) → 403", st == 403)

print("== Formats")
try:
    import soundfile as sf, numpy as np

    d0, sr0 = sf.read(io.BytesIO(WAV), always_2d=True)
    d0 = d0.mean(1)
    for fmt, name in (("FLAC", "t.flac"), ("OGG", "t.ogg")):
        buf = io.BytesIO()
        sf.write(buf, d0, sr0, format=fmt)
        st, b, _ = upload("/predict", name, buf.getvalue())
        ok(f"{fmt} décodé en mémoire", st == 200, b.decode()[:60] if st != 200 else "")
    st_buf = io.BytesIO()
    sf.write(st_buf, np.stack([d0, d0 * 0.5], 1), sr0, format="WAV")
    st, b, _ = upload("/predict", "stereo.wav", st_buf.getvalue())
    ok("WAV stéréo ramené en mono", st == 200)
except ImportError:
    print("  (soundfile absent : FLAC / OGG / stéréo ignorés — lancer avec le venv)")
st, b, _ = upload("/predict", "x.m4a", b"\x00\x00\x00\x18ftypM4A " + b"\x00" * 64)
ok("M4A refusé avec un message (500 JSON, pas de plantage)", st == 500 and "error" in json.loads(b), b.decode()[:70])
st, b, _ = raw("GET", "/models")
ok("le serveur répond encore après un fichier invalide", st == 200)

print("== Banque")
st, b, _ = upload("/embed", "1.wav", WAV)
e = json.loads(b) if st == 200 else {}
ok("/embed → 9984 nombres (6 encodeurs concaténés)", len(e.get("z", [])) == 9984, f"{len(e.get('z', []))}")
import random

random.seed(0)
for n, want in ((3, "pca"), (12, None)):
    Z = [[random.gauss(0, 1) for _ in range(512)] for _ in range(n)]
    st, b, _ = post_json("/project", {"z": Z, "nn": 15, "md": 0.1})
    r = json.loads(b) if st == 200 else {}
    ok(
        f"/project avec {n} sons → {n} points 2-D",
        st == 200 and len(r.get("xy", [])) == n and all(len(p) == 2 for p in r["xy"]),
        f"méthode={r.get('method')}",
    )
    if want:
        ok(f"…par {want} (trop peu pour UMAP)", r.get("method") == want)
st, b, _ = post_json("/project", {"z": [[0.0] * 512]})
ok("/project avec 1 son → 400", st == 400)
import threading

res = []


def _p():
    try:
        res.append(
            post_json(
                "/project", {"z": [[random.gauss(0, 1) for _ in range(512)] for _ in range(12)], "nn": 15, "md": 0.1}
            )[0]
        )
    except Exception as e:
        res.append(type(e).__name__)


ths = [threading.Thread(target=_p) for _ in range(3)]
[t.start() for t in ths]
[t.join() for t in ths]
try:
    alive = raw("GET", "/models")[0] == 200
except Exception:
    alive = False
ok(
    "3 /project SIMULTANÉS : le serveur survit (numba n'est pas réentrant — il abortait le processus)",
    res == [200, 200, 200] and alive,
    str(res),
)

print()
print(("✗ %d contrôle(s) en échec : " % len(bad)) + ", ".join(bad) if bad else "✓ tout est vert")
sys.exit(1 if bad else 0)
