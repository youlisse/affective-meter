#!/usr/bin/env python3
"""Recalcule embeddings_viewer/embeddings.json avec le modèle Affective Meter : V/A prédits et UMAP des 4 jeux.
La liste des sons et les notes humaines sont reprises de l'ancien fichier (mis de côté sous embeddings_anciens_modeles.json).

    HF_HUB_OFFLINE=1 ~/.venvs/p8_local/bin/python tools/make_embeddings.py        # ≈ 15 minutes (0,37 s par son)
"""
import csv, json, pathlib, sys
import numpy as np, umap
from scipy.stats import spearmanr

WEB = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(WEB.parent / "affective_prediction"))
import predict as P

NAME = "affective-meter"
VIEW = WEB / "embeddings_viewer"
OUT, OLD = VIEW / "embeddings.json", VIEW / "embeddings_anciens_modeles.json"

if not OLD.exists():
    OUT.rename(OLD)
sets, cfgs = {}, []
for key, pts in json.loads(OLD.read_text()).items():
    _, ds, cfg = key.rsplit("__", 2)
    if ds == "audio_va": continue                              # retiré : sons non libres de droit
    for p in pts: p["filename"] = "datasets/" + "/".join(p["filename"].split("/")[-3:])     # pas de chemin du serveur dans le fichier publié
    sets.setdefault(ds, pts)
    if cfg not in cfgs:
        cfgs.append(cfg)

# « AAD test » = les 78 sons que CE modèle n'a jamais vus (split_aad.csv) — pas le découpage des anciens modèles
rows = {f"ADD_{int(r['aad_sound_id']):03d}": r for r in csv.DictReader(open(pathlib.Path(P.ICI) / "split_aad.csv"))}
for p in sets["add_all"]:                                      # garde-fou : les identifiants désignent bien les mêmes sons
    r = rows[p["sound_id"]]
    assert r["role"] != "train" or abs(float(r["valence"]) - p["valence_true"]) < 2e-3, p["sound_id"]
split = {i: "test" if r["role"] == "test_held_out" else "train" for i, r in rows.items()}
sets["add_test"] = [{**p, "source": "add_test"} for p in sets["add_all"] if split[p["sound_id"]] == "test"]
META = VIEW / "meta.json"
meta = json.loads(META.read_text())
META.write_text(json.dumps({**meta, "add_split": split}, separators=(",", ":")))

done, new = {}, {}
for ds, pts in sets.items():
    lufs = None                                               # niveau d'origine pour tous les jeux : sur les 78 sons de test, Spearman 0,856 (0,843 une fois ramenés à -23 LUFS ; 2026-12-18)
    for i, p in enumerate(pts):
        path = VIEW.joinpath("datasets", *p["filename"].split("/")[-3:])
        p["_path"] = path
        if path not in done:                                   # AAD test est inclus dans AAD full
            va, emb, _ = P.analyser(P.charger(str(path), lufs))
            done[path] = (va, emb)
        if i % 100 == 0:
            print(f"{ds} {i}/{len(pts)}", flush=True)
    va = np.array([done[p["_path"]][0] for p in pts])
    E = np.array([done[p.pop("_path")][1] for p in pts])
    for cfg in cfgs:
        nn, md = cfg[2:].split("_md")
        xy = umap.UMAP(n_neighbors=int(nn), min_dist=float(md), metric="cosine", random_state=42).fit_transform(E)
        xy = (xy - xy.min(0)) / (xy.max(0) - xy.min(0))
        new[f"{NAME}__{ds}__{cfg}"] = [
            {**p, "ux": round(float(x), 5), "uy": round(float(y), 5), "valence_pred": round(float(v), 4), "arousal_pred": round(float(a), 4)}
            for p, (x, y), (v, a) in zip(pts, xy, va)]
    if not ds.startswith("add_"):                              # AAD : appris dessus, et le test n'a volontairement pas été évalué
        sv = spearmanr(va[:, 0], [p["valence_true"] for p in pts]).statistic
        sa = spearmanr(va[:, 1], [p["arousal_true"] for p in pts]).statistic
        print(f"== {ds:15s} n={len(pts):4d}  Spearman valence {sv:.3f}  arousal {sa:.3f}", flush=True)

OUT.write_text(json.dumps(new, separators=(",", ":")))
print(f"écrit : {OUT} ({OUT.stat().st_size / 1e6:.1f} Mo)")
