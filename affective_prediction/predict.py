"""Valence / arousal d'un son non musical, non vocal : le système complet de l'article.
Fusion de 8 régressions ridge à noyau cosinus (KRR) sur 6 encodeurs audio gelés (3 LAION-CLAP, M2D-CLAP, M2D, EAT),
appris sur les 702 sons de développement d'AAD (Affective Audio Dataset), + note « banque de légendes » (82 k légendes
AudioCaps/Clotho notées une fois par Qwen3-8B ; on moyenne les notes des 20 plus proches du son au sens de CLAP)
+ correction des bords. Notes dans [-1, 1] (valence : désagréable -> agréable ; arousal : calme -> excitant).

usage : python predict.py son1.wav [son2.wav ...] [--voisins 5] [--legendes 5] [--brut]

C'est LE modèle du serveur web (web/clem_app/server_local.py) et du device Max for Live.
Export du 2026-12-18 (export_fusion.zip). Le code vient de l'export (predict.py) ; nos changements :
- 10 premières secondes seulement (export : 30). Au-delà de 10 s l'extracteur CLAP tire un passage AU HASARD
  (rand_trunc) : un même son de 30 s donnait V = +0,11 puis -0,35 ;
- sonie ramenée à -23 LUFS (choix de l'auteur, 2026-12-11) dans preparer() ; sans normalisation le même son joué 20 dB
  moins fort passait d'un arousal de +0,36 à +0,03 ;
- même interface que l'ancien modèle (un seul KRR) : preparer(), charger(), analyser(), M, legendes() ;
- l'embedding rendu est la CONCATÉNATION des sorties finales des 6 encodeurs, chacune de norme 1 (ORDRE ; le cosinus de deux
  embeddings est donc la moyenne des 6 cosines). Les 512 premiers nombres sont l'embedding LAION-CLAP seul ;
- un verrou : les encodeurs M2D et EAT gardent leurs sorties intermédiaires dans des crochets (état partagé).
`--brut` = fusion seule, sans banque ni correction des bords. Le JS du site (embeddings_viewer/js/local.js) refait le
même calcul pour le modèle léger (un seul KRR) : voir context.md.
"""

import argparse, glob, os, sys, threading
import numpy as np, soundfile as sf, torch, torchaudio
import librosa, pyloudnorm
from transformers import ClapAudioModelWithProjection, ClapFeatureExtractor

ICI = os.path.dirname(os.path.abspath(__file__))
MOD = os.path.join(ICI, "modeles")

# ---------- les poids : ce dépôt ne contient aucun modèle d'un tiers (install.command les télécharge chez leurs éditeurs) ----------
F = os.path.join(ICI, "fusion.npz")
if not os.path.exists(F):  # GitHub refuse les fichiers de plus de 100 Mo : 2 morceaux, recollés une fois
    with open(F + ".tmp", "wb") as out:
        for part in sorted(glob.glob(F + ".part*")):
            with open(part, "rb") as m:
                out.write(m.read())
    os.replace(F + ".tmp", F)
for n in ("clap_unfused", "larger_clap_general", "larger_clap_music_and_speech", "eat"):
    if not os.path.exists(os.path.join(MOD, n, "model.safetensors")):
        raise SystemExit(
            f"{os.path.join(MOD, n, 'model.safetensors')} is missing: run install.command (it downloads the encoders from their publishers)."
        )
M2D_PTH = {
    "m2d": ("m2d_vit_base-80x1001p16x16-221006-mr7_as_46ab246d", "weights_ep69it3124-0.47929.pth"),
    "m2d_clap": ("m2d_clap_vit_base-80x1001p16x16-240128_AS-FT_enconly", "weights_ep67it3124-0.48558.pth"),
}
for f in [os.path.join(MOD, "m2d", "portable_m2d.py")] + [os.path.join(MOD, "m2d", d, w) for d, w in M2D_PTH.values()]:
    if not os.path.exists(f):
        raise SystemExit(
            f"{f} is missing. The M2D / M2D-CLAP weights belong to NTT (evaluation licence: no redistribution), so they are not in this repository: "
            "download them from NTT as listed in modeles/LICENCES.txt."
        )
DEV = "cuda" if torch.cuda.is_available() else "cpu"  # le CPU d'un Mac M4 : 0,37 s par son, autant que le GPU (mps)
M = np.load(os.path.join(ICI, "fusion.npz"))
BQ = np.load(
    os.path.join(ICI, "banque_legendes.npz")
)  # 81 862 légendes : plongement CLAP audio-texte (T), note Qwen3-8B V/A (notes), texte (txt)
BQ_T, BQ_N = BQ["T"].astype(np.float32), BQ["notes"].astype(np.float32)
MEMBRES = [str(x) for x in M["membres"]]
SR, MAX_S, LUFS = 48000, 10, -23.0
ORDRE = (
    "clap_unfused",
    "larger_clap_general",
    "larger_clap_music_and_speech",
    "m2d_clap",
    "m2d",
    "eat_as2m",
)  # ordre des blocs de l'embedding
_VERROU = threading.Lock()


def preparer(w, s, lufs=LUFS):
    """Une onde quelconque -> mono, 48 kHz, 10 premières secondes, -23 LUFS (lufs=None : niveau d'origine, pour les jeux extérieurs)."""
    w = np.asarray(w, np.float32)
    if w.ndim > 1:
        w = w.mean(-1)
    if s != SR:
        w = librosa.resample(w, orig_sr=s, target_sr=SR)
    w = w[: MAX_S * SR]
    if len(w) and lufs is not None:
        rep = np.tile(w, int(np.ceil(0.5 * SR / len(w)))) if len(w) < 0.5 * SR else w  # la mesure veut au moins 0,4 s
        l = pyloudnorm.Meter(SR).integrated_loudness(rep.astype(np.float64))
        if np.isfinite(l):  # -inf : silence
            w = np.clip(w * 10 ** ((lufs - l) / 20), -1, 1)
    return w.astype(np.float32)


def charger(p, lufs=LUFS):
    return preparer(*sf.read(p, dtype="float32"), lufs)


# ---------- encodeurs (chargés une fois) ----------
CLAP = {}
for nom in ("clap_unfused", "larger_clap_general", "larger_clap_music_and_speech"):
    CLAP[nom] = (
        ClapFeatureExtractor.from_pretrained(os.path.join(MOD, nom)),
        ClapAudioModelWithProjection.from_pretrained(os.path.join(MOD, nom)).to(DEV).eval(),
    )


@torch.no_grad()
def couches_clap(nom, w):
    """7 sorties de couche de HTS-AT (moyennées dans le temps), sortie avant projection, embedding 512-D (norme 1)."""
    fe, enc = CLAP[nom]
    x = fe([w], sampling_rate=fe.sampling_rate, return_tensors="pt").to(DEV)
    o = enc.audio_model(input_features=x["input_features"], is_longer=x.get("is_longer"), output_hidden_states=True)
    proj = torch.nn.functional.normalize(enc.audio_projection(o.pooler_output), dim=-1)
    return [h[0].float().mean((-2, -1)).cpu().numpy() for h in o.hidden_states] + [
        o.pooler_output[0].float().cpu().numpy(),
        proj[0].float().cpu().numpy(),
    ]


def avec_crochets(model):
    """sorties de chaque bloc Transformer, moyennées sur les jetons (comme à l'apprentissage)."""
    blocs = None
    for n, mod in model.named_modules():
        if (
            isinstance(mod, (torch.nn.ModuleList, torch.nn.Sequential))
            and n.split(".")[-1] in ("blocks", "layers", "block")
            and len(mod) >= 6
        ):
            if blocs is None or len(mod) > len(blocs):
                blocs = mod
    acc = {}

    def crochet(i):
        def f(_, __, out):
            x = out[0] if isinstance(out, tuple) else out
            acc.setdefault(i, []).append(x.detach().float().reshape(-1, x.shape[-1]).mean(0))

        return f

    for i, b in enumerate(blocs):
        b.register_forward_hook(crochet(i))
    return acc, len(blocs)


sys.path.insert(0, os.path.join(MOD, "m2d"))
from portable_m2d import PortableM2D

M2D = {n: PortableM2D(os.path.join(MOD, "m2d", d, w)).to(DEV).eval() for n, (d, w) in M2D_PTH.items()}
ACC = {n: avec_crochets(m) for n, m in M2D.items()}
sys.path.insert(0, MOD)
from eat.modeling_eat import EATModel  # code d'EAT inclus (modeles/eat), sans téléchargement

EAT = EATModel.from_pretrained(os.path.join(MOD, "eat")).to(DEV).eval()
ACC["eat_as2m"] = avec_crochets(EAT)


@torch.no_grad()
def couches_bloc(nom, w16):
    acc, n = ACC[nom]
    acc.clear()
    w16 = w16.to(DEV)
    if nom == "eat_as2m":
        w = w16 - w16.mean()
        mel = torchaudio.compliance.kaldi.fbank(
            w[None],
            htk_compat=True,
            sample_frequency=16000,
            use_energy=False,
            window_type="hanning",
            num_mel_bins=128,
            dither=0.0,
            frame_shift=10,
        )
        mel = torch.nn.functional.pad(mel, (0, 0, 0, max(0, 1024 - len(mel))))[:1024]
        fin = EAT.extract_features(((mel + 4.268) / (4.569 * 2))[None, None])[0, 0]
    else:
        fin = M2D[nom].get_scene_embeddings(w16[None])[0]
    return [torch.stack(acc[i]).mean(0).cpu().numpy() for i in range(n)] + [fin.float().cpu().numpy().reshape(-1)]


# ---------- têtes KRR (5 modèles de pli par membre, comme à l'apprentissage) ----------
def nrm(X, mu):
    Z = X - mu
    return Z / (np.linalg.norm(Z, axis=-1, keepdims=True) + 1e-12)


TETES = []
for m in range(len(MEMBRES)):
    X = M[f"m{m}_X"]
    L = []
    for k in range(5):
        mu = M[f"m{m}_pli{k}_mu"]
        L.append(
            (float(M[f"m{m}_pli{k}_g"]), mu, nrm(X[M["fold"] != k], mu), M[f"m{m}_pli{k}_alpha"], M[f"m{m}_pli{k}_ym"])
        )
    TETES.append(L)
XV = M["voisins_X"]
MUV = XV.mean(0)
ZV = nrm(XV, MUV)


def representation(m, C):
    rep = MEMBRES[m]
    if rep.endswith("_avant_projection"):  # sortie de HTS-AT avant projection, norme 1
        v = C[-2].astype(np.float32)
        return v / np.linalg.norm(v)
    n = int(M[f"m{m}_n_couches"])
    L = []
    for i in range(n):
        h = C[i].astype(np.float16).astype(np.float32) - M[f"m{m}_mu_couche_{i}"]
        L.append(h / (np.linalg.norm(h) + 1e-12))
    return np.concatenate(L) / np.sqrt(n)


def legendes(emb):
    """Indices des légendes de la banque les plus proches (au sens de CLAP audio-texte) de l'embedding LAION-CLAP 512-D (= emb[:512])."""
    with np.errstate(all="ignore"):  # numpy sur Mac (Accelerate) signale à tort des débordements ici
        return np.argsort(-(BQ_T @ emb))[: int(M["banque_k"])]


def empiler(p, leg):
    """Note de la banque (moyenne des notes des légendes les plus proches) combinée à la fusion par une régression linéaire apprise hors pli."""
    n = BQ_N[leg].mean(0)
    W = M["empile_W"]
    return np.array([W[j, 0] * p[j] + W[j, 1] * n[j] + W[j, 2] for j in range(2)])


def mappe(p, tp, tn):
    """Sortie -> note de même rang (table lissée), prolongée linéairement hors de la plage de la table."""
    out = np.interp(p, tp, tn)
    m = max(5, len(tp) // 20)
    if p > tp[-1]:
        out = tn[-1] + np.polyfit(tp[-m:], tn[-m:], 1)[0] * (p - tp[-1])
    if p < tp[0]:
        out = tn[0] + np.polyfit(tp[:m], tn[:m], 1)[0] * (p - tp[0])
    return out


def corriger(p, kv):
    """Correction des bords. p : (valence, arousal) après la banque ; kv : noyau du son aux 702 sons appris. Rend p étiré vers q."""
    q = np.array([mappe(p[j], M["table_pred"][:, j], M["table_notes"][:, j]) for j in range(2)])  # note de même rang
    o = np.argsort(-kv)[: int(M["voisins_n"])]
    w = kv[o] / kv[o].sum()
    notes = M["notes"]
    c = -np.sqrt(w @ (notes[o] - w @ notes[o]) ** 2)
    E = M["etire"]  # désaccord des notes des voisins (par axe)
    s = np.clip(E[:, 0] + E[:, 1] * (c - E[:, 2]) / E[:, 3], 0, 1)
    return p + s * (q - p)


def analyser(w, brut=False):
    """Onde préparée (preparer) -> ((valence, arousal), embedding = sorties des 6 encodeurs concaténées (chacune de norme 1),
    similarité à chacun des 702 sons appris)."""
    w16 = torchaudio.functional.resample(torch.from_numpy(w), SR, 16000)
    with _VERROU:
        C = {n: couches_clap(n, w) for n in CLAP}
        C.update({n: couches_bloc(n, w16) for n in ("m2d", "m2d_clap", "eat_as2m")})
    with np.errstate(all="ignore"):
        preds = []
        for m, rep in enumerate(MEMBRES):
            enc = rep.removeprefix("couches_").removesuffix("_avant_projection")
            v = representation(m, C[enc])
            preds.append(np.mean([np.exp(g * (Z @ nrm(v, mu) - 1)) @ al + ym for g, mu, Z, al, ym in TETES[m]], 0))
        va = np.mean(preds, 0)
        emb = np.concatenate([C[n][-1] / (np.linalg.norm(C[n][-1]) + 1e-12) for n in ORDRE]).astype(np.float32)
        cs = ZV @ nrm(representation(MEMBRES.index("couches_clap_unfused"), C["clap_unfused"]), MUV)
        if not brut:
            va = corriger(empiler(va, legendes(C["clap_unfused"][-1])), np.exp(float(M["voisins_gamma"]) * (cs - 1)))
    return va, emb, np.exp(cs - 1)  # np.exp(cs - 1) : la même échelle de « similarité » qu'avec un seul KRR (γ = 1)


def predire(p, brut=False):
    va, _, k = analyser(charger(p), brut)
    return va, k


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("sons", nargs="+")
    a.add_argument("--voisins", type=int, default=0)
    a.add_argument(
        "--legendes", type=int, default=0, help="affiche les N légendes de la banque les plus proches et leur note"
    )
    a.add_argument(
        "--brut",
        action="store_true",
        help="fusion KRR seule : sans banque ni correction des bords (prédiction tassée vers la moyenne)",
    )
    a = a.parse_args()
    for p in a.sons:
        (val, aro), k = predire(p, a.brut)
        print(f"{os.path.basename(p)} : valence {val:+.2f}  arousal {aro:+.2f}")
        for i in np.argsort(-k)[: a.voisins]:
            print(
                f"    voisin (similarité {k[i]:.2f}) V {M['notes'][i, 0]:+.2f} A {M['notes'][i, 1]:+.2f}  {M['descriptions'][i]}"
            )
        if a.legendes:
            emb = analyser(charger(p), a.brut)[1]
            for i in legendes(emb[:512])[: a.legendes]:
                print(f"    légende V {BQ_N[i, 0]:+.2f} A {BQ_N[i, 1]:+.2f}  {BQ['txt'][i]}")
