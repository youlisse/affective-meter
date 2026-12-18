# -*- coding: utf-8 -*-
"""
server_local.py — le visualiseur d'embeddings (/) et le modèle Affective Meter derrière
====================================================================================================
Le modèle : ../../affective_prediction/predict.py (une seule copie sur le disque).
La page : ../embeddings_viewer/ (servie telle quelle à la racine).

Usage :
  ~/.venvs/p8_local/bin/python server_local.py [--port 8010]
"""
import argparse, csv, io, json, os, re, sys, threading, time, warnings
warnings.filterwarnings("ignore", message="n_jobs value 1 overridden")   # umap : random_state ⇒ un seul cœur, voulu
import numpy as np
import torch
from flask import Flask, request, jsonify, send_from_directory, abort

HERE       = os.path.dirname(os.path.abspath(__file__))
VIEWER_DIR = os.path.normpath(os.path.join(HERE, "..", "embeddings_viewer"))     # le visualiseur d'embeddings, servi à la racine
sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", "..", "affective_prediction")))
import predict as P                                       # charge le modèle (quelques secondes)

NAME       = "affective-meter"
EXPORT_DIR = os.environ.get("P8_EXPORT_DIR", os.path.expanduser("~/Downloads"))   # où va « Export CSV »

app = Flask(__name__)
_model_lock = threading.Lock()
# numba (couche de threads « workqueue ») n'est pas réentrant : deux UMAP en même temps font ABORT le processus ENTIER (« Concurrent access has
# been detected », code 134) — la préchauffe de démarrage comprise. Reproduit : 3 /project simultanés tuaient le serveur. Un verrou suffit.
_umap_lock = threading.Lock()


# ── Qui a le droit de parler à ce serveur ─────────────────────────────────────
# Une seule application, une seule origine : le visualiseur (/) et la prédiction (/predict) sont servis par ce même
# serveur, donc plus de CORS. N'importe quelle autre page web ouverte dans le navigateur peut pourtant viser
# 127.0.0.1 : un navigateur joint toujours `Origin` à un POST inter-origine, on refuse celui qui n'est pas le nôtre.
ALLOWED_HOSTS = None                                      # fixé au démarrage si le serveur n'écoute que sur la boucle locale


@app.before_request
def _guard():
    # DNS rebinding : une page qui rebascule son nom de domaine sur 127.0.0.1 est « même origine » ; son en-tête Host la trahit.
    if ALLOWED_HOSTS is not None and request.host.rsplit(":", 1)[0] not in ALLOWED_HOSTS:
        return jsonify({"error": f"host not allowed: {request.host}"}), 403
    origin = request.headers.get("Origin")
    if request.method == "POST" and origin and origin != request.host_url.rstrip("/"):
        return jsonify({"error": f"origin not allowed: {origin}"}), 403


def predict_audio(waveform_np, sr):
    """→ valence, arousal, embedding (sorties des 6 encodeurs concaténées), similarité aux 702 sons appris (la préparation du son est dans P.preparer)."""
    va, z, k = P.analyser(P.preparer(waveform_np, sr))
    return float(va[0]), float(va[1]), z, k


def _code_version():
    """Empreinte des CSS/JS du visualiseur : change dès qu'on en édite un."""
    return max(int(os.path.getmtime(os.path.join(VIEWER_DIR, d, f))) for d in ("css", "js") for f in os.listdir(os.path.join(VIEWER_DIR, d)))


@app.route("/")
def index():
    """index.html, dont les CSS/JS sont servis sous /v/<empreinte>/… : une URL qui change avec le code ne peut pas être périmée dans
    le cache du navigateur. (L'ancien serveur statique n'envoyait aucun Cache-Control : Chrome gardait des heures un CSS/JS d'avant,
    et un rechargement normal affichait un HTML neuf avec de vieux scripts.) Les modules importés (./gl.js…) héritent du préfixe."""
    with open(os.path.join(VIEWER_DIR, "index.html"), encoding="utf-8") as f:
        html = re.sub(r'(href|src)="((?:css|js)/[^"]+)"', rf'\1="/v/{_code_version()}/\2"', f.read())
    return html, {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache"}

@app.route("/v/<version>/<path:filename>")
def viewer_versioned(version, filename):
    return send_from_directory(VIEWER_DIR, filename)

@app.route("/<path:filename>")
def viewer_file(filename):
    """Le reste du visualiseur : js/, css/, fonts/, datasets/, embeddings.json… Route générique, donc la plus
    faible : /models, /embed… passent avant. send_from_directory refuse de sortir du dossier."""
    return send_from_directory(VIEWER_DIR, filename)

@app.route("/models")
def models():
    return jsonify({"models": [NAME], "current": NAME})

def _read_upload(f):
    """Décode un fichier envoyé en mono. libsndfile lit en mémoire : WAV, FLAC, OGG/Opus, MP3, AIFF…
    (pas M4A ni AAC : c'est pourquoi le visualiseur ne les accepte pas)."""
    import soundfile as sf
    try:
        data, sr = sf.read(io.BytesIO(f.read()), always_2d=False)
    except Exception as e:                                   # le message de libsndfile cite un objet Python : illisible pour l'utilisateur
        raise ValueError(f"Cannot read this file ({str(e).rsplit(': ', 1)[-1].strip('. ')}). Supported: WAV, MP3, FLAC, OGG, AIFF.") from None
    if data.ndim == 2:
        data = data.mean(axis=1)
    return data, sr


@app.route("/predict", methods=["POST"])
def predict_route():
    if "audio" not in request.files:
        return jsonify({"error": "No audio file"}), 400
    try:
        data, sr = _read_upload(request.files["audio"])
        with _model_lock:
            valence, arousal, _z, k = predict_audio(data, sr)
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    near = [{"description": str(P.M["descriptions"][i]), "similarity": float(k[i])} for i in np.argsort(-k)[:3]]
    return jsonify({"valence": valence, "arousal": arousal, "neighbours": near, "model": NAME})


# ── Banque de sons du visualiseur d'embeddings (ajout UI, ne touche pas au modèle) ─────────────
# Le visualiseur est statique (python -m http.server :8010) : il n'a pas de modèle. Pour placer des sons
# de l'utilisateur, il envoie chaque fichier à /embed (embedding + V/A prédits par le modèle COURANT)
# puis demande une projection 2-D à /project. CORS : seulement l'origine du visualiseur (voir _guard / _cors).
@app.route("/embed", methods=["POST"])
def embed():
    if "audio" not in request.files:
        return jsonify({"error": "No audio file"}), 400
    try:
        data, sr = _read_upload(request.files["audio"])
        with _model_lock:
            valence, arousal, z, _k = predict_audio(data, sr)
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    return jsonify({"valence": valence, "arousal": arousal, "model": NAME,
                    "z": [round(float(x), 4) for x in z]})


@app.route("/export_csv", methods=["POST"])
def export_csv():
    """« Export CSV » de My sounds : nom, valence, arousal. C'est le serveur qui écrit le fichier (dans ~/Downloads),
    parce que la fenêtre du device Max (jweb) ne sait pas télécharger."""
    try:
        rows = [(str(n), f"{float(v):.4f}", f"{float(a):.4f}") for n, v, a in request.get_json(silent=True)["rows"]]
    except Exception:
        return jsonify({"error": "bad rows"}), 400
    if not rows:
        return jsonify({"error": "Nothing to export"}), 400
    path = os.path.join(EXPORT_DIR, time.strftime("affective-meter_%Y-%m-%d_%H%M%S.csv"))
    try:
        with open(path, "w", newline="", encoding="utf-8-sig") as f:      # utf-8-sig : Excel lit les accents
            csv.writer(f).writerows([("name", "valence", "arousal"), *rows])
    except OSError as e:
        return jsonify({"error": str(e)}), 500
    return jsonify({"path": path.replace(os.path.expanduser("~"), "~", 1), "n": len(rows)})


@app.route("/project", methods=["POST"])
def project():
    """Embeddings (n × d) → coordonnées 2-D par UMAP — la MÊME méthode que les autres jeux du visualiseur
    (nn = n_neighbors, md = min_dist ; cosinus, graine 42 pour la reproductibilité). PCA en repli : moins de 8 sons
    (UMAP est instable sous ce seuil) ou umap-learn absent.
    Hypothèse non vérifiable d'ici : extract_embeddings.py a pu utiliser une autre métrique ; le cosinus est le choix
    naturel pour des embeddings dont chaque bloc est de norme 1."""
    payload = request.get_json(force=True, silent=True) or {}
    try:
        Z = np.asarray(payload.get("z", []), dtype=np.float32)
        n = len(Z)
        if n < 2:
            return jsonify({"error": "need at least 2 sounds"}), 400
        nn = int(payload.get("nn", 15)); md = float(payload.get("md", 0.1))
        xy, method = None, "pca"
        if n >= 8:
            try:
                import umap
                with _umap_lock:
                    xy = umap.UMAP(n_neighbors=max(2, min(nn, n - 1)), min_dist=md, metric="cosine", random_state=42).fit_transform(Z)
                method = "umap"
            except Exception as e:                      # umap-learn absent, ou numba qui échoue : la PCA dépanne, et method le dit
                print(f"⚠ UMAP indisponible ({e}) — repli sur PCA")
                xy = None
        if xy is None:
            from sklearn.decomposition import PCA
            xy = PCA(n_components=2).fit_transform(Z)
        return jsonify({"xy": np.asarray(xy, dtype=float).round(5).tolist(), "method": method})
    except Exception as e:
        return jsonify({"error": str(e)}), 500


def _warm_umap():
    """La 1re UMAP compile ses noyaux numba (~3 s) : on la fait au démarrage, en tâche de fond, pour que l'utilisateur ne l'attende pas."""
    try:
        import umap
        with _umap_lock:
            umap.UMAP(n_neighbors=10, min_dist=0.1, metric="cosine", random_state=42).fit_transform(
                np.random.RandomState(0).rand(40, 512).astype("float32"))
    except Exception:
        pass


# ── Dossier de sons choisi depuis la bande du device Max for Live (« Add folder… ») ──────────────────────────────
# Le glisser-déposer ne fonctionne pas dans un jweb : Max ouvre le sélecteur de dossier et envoie le chemin à la page ; la page
# l'enregistre ici (POST /bank_dir), lit chaque fichier (GET /bank_file?i=N) et le donne à la banque « My sounds » comme s'il avait
# été déposé. On ne sert que les fichiers audio de CE dossier, par indice (jamais par chemin), et seulement à une page de la même origine.
BANK_EXT = (".wav", ".mp3", ".flac", ".ogg", ".oga", ".opus", ".aif", ".aiff")
BANK_MAX = 500                                        # le plafond de « My sounds »
_bank_dir, _bank_files = None, []


def _posix_path(p):
    """Chemin de Max (« Macintosh HD:/Users/… », ou POSIX) → chemin POSIX réel."""
    p = (p or "").strip().strip('"')
    m = re.match(r"^([^:/]+):(/.*)$", p)
    if m:
        vol, rest = m.groups()
        cand = os.path.join("/Volumes", vol)           # /Volumes/<disque de démarrage> est un lien vers « / »
        p = os.path.join(cand, rest.lstrip("/")) if os.path.isdir(cand) else rest
    return os.path.realpath(os.path.expanduser(p))


@app.route("/bank_dir", methods=["POST"])
def bank_dir():
    global _bank_dir, _bank_files
    d = _posix_path((request.get_json(silent=True) or {}).get("path", ""))
    if not os.path.isdir(d):
        return jsonify({"error": f"Not a folder: {d}"}), 400
    files = []
    for root, dirs, fs in os.walk(d):
        dirs[:] = sorted(x for x in dirs if not x.startswith("."))
        for f in sorted(fs):
            if f.startswith(".") or not f.lower().endswith(BANK_EXT):
                continue
            files.append(os.path.relpath(os.path.join(root, f), d))
            if len(files) >= BANK_MAX:
                break
        if len(files) >= BANK_MAX:
            break
    if not files:
        return jsonify({"error": "No audio files in this folder (WAV, MP3, FLAC, OGG, AIFF)"}), 400
    _bank_dir, _bank_files = d, files
    return jsonify({"dir": os.path.basename(d.rstrip("/")) or d, "n": len(files), "files": files, "truncated": len(files) >= BANK_MAX})


@app.route("/bank_file")
def bank_file():
    try:
        i = int(request.args.get("i", ""))
    except ValueError:
        abort(400)
    if _bank_dir is None or not (0 <= i < len(_bank_files)):
        abort(404)
    return send_from_directory(_bank_dir, _bank_files[i])   # send_from_directory refuse de sortir du dossier


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", help="ignoré : il n'y a qu'un modèle (le device Max for Live passe encore cette option)")
    parser.add_argument("--port",  type=int, default=8010)
    parser.add_argument("--host",  default="127.0.0.1")
    args = parser.parse_args()
    if args.host in ("127.0.0.1", "localhost"):
        ALLOWED_HOSTS = {"127.0.0.1", "localhost"}
    # Le serveur partage la machine avec Live : une inférence CLAP par son (des centaines pour un gros dossier), sur tous les cœurs et à pleine
    # priorité, fait craquer l'audio et ramer l'interface. Priorité basse + la moitié des cœurs ; P8_THREADS pour en décider autrement.
    try:
        os.nice(10)
    except OSError:
        pass
    torch.set_num_threads(int(os.environ.get("P8_THREADS", max(1, (os.cpu_count() or 4) // 2))))
    print(f"✓ Modèle prêt : {NAME}")
    threading.Thread(target=_warm_umap, daemon=True).start()
    print(f"\n🎵 http://localhost:{args.port}")
    app.run(host=args.host, port=args.port, debug=False)
