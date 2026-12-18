#!/usr/bin/env python3
"""Invariants dont dépendent les visus. À relancer après chaque remplacement de embeddings.json.

    python3 tools/check_data.py

Chaque test correspond à une AFFIRMATION faite à l'écran. Si l'un échoue, l'affirmation est fausse
et il faut changer l'UI (pas le test).

  [ordre]   même ordre de sons et mêmes labels vrais pour tous les modèles d'un jeu
            → data-worker.js range les labels une seule fois par jeu
  [preds]   les prédictions ne dépendent pas du réglage UMAP
            → idem, une seule paire (V,A) prédite par modèle × jeu
  [split]   add_test ⊂ add_all ; le split (affective_prediction/split_aad.csv) coïncide avec embeddings.json
            → groupes « entraînement / validation / test » et l'avertissement « scores optimistes »
  [emos]    EmoSoundscapes : 600 « r_* » en 6 catégories × 100, 613 mélanges ; σ ≈ 0.577
            → couleurs « Catégorie » et note du HUD
"""

import collections, csv, json, pathlib, re, sys
import numpy as np

ROOT = pathlib.Path(__file__).resolve().parent.parent
d = json.load(open(ROOT / "embeddings_viewer" / "embeddings.json"))
fails = []


def check(name, ok, detail=""):
    print(("  ✓ " if ok else "  ✗ ") + name + (f"  {detail}" if detail else ""))
    if not ok:
        fails.append(name)


by = collections.defaultdict(dict)
for k, v in d.items():
    p = k.split("__")
    by[p[-2]][("__".join(p[:-2]), p[-1])] = v

print("[ordre]")
for ds, items in by.items():
    ref = None
    ok_ids = ok_true = True
    for v in items.values():
        ids = [x["sound_id"] for x in v]
        t = [(x["valence_true"], x["arousal_true"]) for x in v]
        if ref is None:
            ref = (ids, t)
        else:
            ok_ids &= ids == ref[0]
            ok_true &= t == ref[1]
    check(f"{ds}: ordre identique", ok_ids)
    check(f"{ds}: labels vrais identiques", ok_true)

print("[preds]")
g = collections.defaultdict(list)
for k, v in d.items():
    p = k.split("__")
    g["__".join(p[:-1])].append([(x["valence_pred"], x["arousal_pred"]) for x in v])
check("prédictions indépendantes de nn/md", all(all(l == L[0] for l in L) for L in g.values()))

print("[split]")
rows = {
    f"ADD_{int(r['aad_sound_id']):03d}": r["role"]
    for r in csv.DictReader(open(ROOT.parent / "affective_prediction" / "split_aad.csv"))
}
a = {x["sound_id"]: x for x in by["add_all"][next(iter(by["add_all"]))]}
t = {x["sound_id"] for x in by["add_test"][next(iter(by["add_test"]))]}
check("add_test ⊂ add_all", t <= set(a))
check("split test du CSV = add_test", {i for i, r in rows.items() if r == "test_held_out"} == t)
cnt = collections.Counter(rows.values())
check("78 sons de test, les autres appris", cnt["test_held_out"] == 78 and len(rows) == len(a), str(dict(cnt)))
meta = json.load(open(ROOT / "embeddings_viewer" / "meta.json"))["add_split"]
check("meta.json = CSV", all(meta[i] == ("test" if r == "test_held_out" else "train") for i, r in rows.items()))

print("[emos]")
e = by["emosoundscapes"][next(iter(by["emosoundscapes"]))]
files = [x["filename"].split("/")[-1] for x in e]
real = [f for f in files if f.startswith("r_")]
cats = collections.Counter(re.match(r"r_\d*([a-z]+)", f).group(1) for f in real)
check(
    "600 réels + 613 mélanges",
    (len(real), len(files) - len(real)) == (600, 613),
    f"({len(real)} + {len(files) - len(real)})",
)
check("6 catégories × 100", len(cats) == 6 and set(cats.values()) == {100}, str(dict(cats)))
sv = float(np.std([x["valence_true"] for x in e]))
check("σ(valence) ≈ 1/√3", abs(sv - 3**-0.5) < 0.01, f"σ={sv:.4f}")

print()
print(
    "✗ %d invariant(s) violé(s) — l'UI affirme quelque chose de faux" % len(fails)
    if fails
    else "✓ tous les invariants tiennent"
)
sys.exit(1 if fails else 0)
