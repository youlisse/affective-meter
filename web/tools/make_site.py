#!/usr/bin/env python3
"""make_site.py — fabrique ../site/ : la même page, sans serveur, à mettre sur GitHub Pages. Le modèle tourne dans le navigateur.
À relancer après une modification de la page ou du modèle.

    HF_HUB_OFFLINE=1 ~/.venvs/p8_local/bin/python tools/make_site.py        # il faut : pip install onnx onnxruntime
    … tools/make_site.py --avec-donnees  # publier aussi embeddings.json et l'audio d'EmoSoundscapes (par défaut : rien, la page n'a que le glisser-déposer)
    … tools/make_site.py --avec-donnees --avec-aad   # + l'audio AAD (sons de la BBC : vérifier les droits avant)

ATTENTION (2026-12-18) : ce script exporte l'ANCIEN modèle léger (un seul KRR : krr_clap.npz, banque, bords) ; `predict.py` est
maintenant la fusion de l'article et ne le contient plus. La page en ligne actuelle vient de l'ancien `predict.py` ; pour la refaire il
faut le retrouver (étiquette git `avant-nettoyage` en local, ou le premier commit du dépôt).
"""
import argparse, hashlib, json, pathlib, shutil, subprocess, sys, tempfile
import numpy as np, soundfile as sf

ap = argparse.ArgumentParser()
ap.add_argument("--avec-aad", action="store_true")
ap.add_argument("--avec-donnees", action="store_true")
a = ap.parse_args()

WEB = pathlib.Path(__file__).resolve().parent.parent
SRC, SITE = WEB / "embeddings_viewer", WEB.parent / "site"
MODELE = WEB.parent / "affective_prediction"
SITE.mkdir(exist_ok=True)

# ── la page
rien = shutil.ignore_patterns(".DS_Store")
for d in ("css", "js", "fonts"):
    shutil.copytree(SRC / d, SITE / d, dirs_exist_ok=True, ignore=rien)
shutil.copytree(WEB / "site_lib", SITE / "lib", dirs_exist_ok=True, ignore=rien)
for f in ("meta.json", "anchors.json") + (("embeddings.json",) if a.avec_donnees else ()):
    shutil.copy(SRC / f, SITE / f)
if not a.avec_donnees:                                    # sans banque de référence : la page n'a que le glisser-déposer
    (SITE / "embeddings.json").unlink(missing_ok=True)
    shutil.rmtree(SITE / "datasets", ignore_errors=True)

html = (SRC / "index.html").read_text()
drapeaux = 'data-backend="browser"' + ("" if a.avec_aad else ' data-noaudio="ADD_DataBase"')
for avant, apres in (
    ("<html", f"<html {drapeaux}"),
    ("Each sound is embedded by the server (<code>./lancer.sh</code>) with its current model — WAV, MP3, FLAC, OGG or AIFF.",
     "Sounds are analysed <b>in your browser</b>: nothing is uploaded. The first time, the model is downloaded (about 230 MB). WAV, MP3, FLAC or OGG."),
):
    assert avant in html, avant
    html = html.replace(avant, apres, 1)
(SITE / "index.html").write_text(html)
(SITE / ".nojekyll").touch()                             # GitHub Pages sert les fichiers tels quels

# ── l'audio des jeux de référence, en MP3 (en WAV : 1,1 Go, au-delà de la limite de GitHub Pages)
jeux = (["EmoSoundscapes"] + (["ADD_DataBase"] if a.avec_aad else [])) if a.avec_donnees else []
if not a.avec_aad:
    shutil.rmtree(SITE / "datasets" / "ADD_DataBase", ignore_errors=True)
for jeu in jeux:
    dest = SITE / "datasets" / jeu / "resampled_48000"
    dest.mkdir(parents=True, exist_ok=True)
    for wav in sorted((SRC / "datasets" / jeu / "resampled_48000").glob("*.wav")):
        mp3 = dest / (wav.stem + ".mp3")
        if not mp3.exists():
            sf.write(mp3, *sf.read(wav), format="MP3")
    print(f"audio : {jeu}", flush=True)

# ── le modèle
sys.path.insert(0, str(MODELE))
import predict as P                                      # pour le niveau LUFS : une seule source

dossier = SITE / "model"
fiche = dossier / "model.json"
recent = max((MODELE / "krr_clap.npz").stat().st_mtime, (WEB / "tools" / "export_onnx.py").stat().st_mtime)
if not fiche.exists() or fiche.stat().st_mtime < recent:
    with tempfile.TemporaryDirectory() as t:
        onnx = pathlib.Path(t) / "model.onnx"
        subprocess.run([sys.executable, str(WEB / "tools" / "export_onnx.py"), str(onnx)], check=True)
        octets = onnx.read_bytes()
    dossier.mkdir(exist_ok=True)
    for vieux in dossier.glob("part*.bin"):
        vieux.unlink()
    parts = []
    for i in range(0, len(octets), 45_000_000):          # GitHub refuse les fichiers de plus de 100 Mo
        parts.append(f"part{len(parts)}.bin")
        (dossier / parts[-1]).write_bytes(octets[i : i + 45_000_000])
    info = {"parts": parts, "bytes": len(octets), "version": hashlib.sha1(octets).hexdigest()[:12]}
else:
    info = json.loads(fiche.read_text())
# la banque de légendes (predict.empiler) : plongements float16 tels quels, découpés comme le modèle (GitHub refuse > 100 Mo), notes en float32
T16 = np.ascontiguousarray(P.BQ["T"], dtype="<f2").tobytes()
for vieux in dossier.glob("bank*.bin"):
    vieux.unlink()
bparts = []
for i in range(0, len(T16), 45_000_000):
    bparts.append(f"bank{len(bparts)}.bin")
    (dossier / bparts[-1]).write_bytes(T16[i : i + 45_000_000])
(dossier / "bank_notes.bin").write_bytes(np.ascontiguousarray(P.BQ_N, dtype="<f4").tobytes())
fiche.write_text(json.dumps({**info, "lufs": P.LUFS, "bank": {"parts": bparts, "bytes": len(T16), "d": int(P.BQ_T.shape[1]), "version": hashlib.sha1(T16).hexdigest()[:12]}}))
# l'empilement, la correction des bords (predict.empiler / mappe / corriger) : refaits en JS par local.js
M = P.M
(dossier / "correction.json").write_text(json.dumps({
    "W": M["empile_W"].tolist(), "bk": int(M["banque_k"]), "tp": M["table_pred"].T.tolist(), "tn": M["table_notes"].T.tolist(), "notes": M["notes"].tolist(),
    "vg": float(M["voisins_gamma"]), "vn": int(M["voisins_n"]), "ab": M["etire_ab"].tolist(), "z": M["etire_z"].tolist()}))

total = sum(f.stat().st_size for f in SITE.rglob("*") if f.is_file() and ".git" not in f.parts)
print(f"✓ {SITE}  ({total / 1e6:.0f} Mo ; limite GitHub Pages : 1000)")
