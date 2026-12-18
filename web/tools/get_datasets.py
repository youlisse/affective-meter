#!/usr/bin/env python3
"""Télécharge les deux jeux de sons de référence CHEZ LEURS AUTEURS dans embeddings_viewer/datasets/ (rien n'est redistribué ici).
AAD : https://doi.org/10.5281/zenodo.18922641 · Emo-Soundscapes : https://www.metacreation.net/projects/emo-soundscapes
Les sons gardent leur format d'origine (le dossier s'appelle resampled_48000 pour la page ; predict.py rééchantillonne lui-même)."""

import csv, hashlib, pathlib, subprocess, sys, zipfile

WEB = pathlib.Path(__file__).resolve().parent.parent
DATA = WEB / "embeddings_viewer" / "datasets"
DL = DATA / ".downloads"
AAD_URL = "https://zenodo.org/api/records/18922642/files/AAD%20Sounds.zip/content"
AAD_MD5 = "f8e07a2f3596c58e561a5caeb87a2d41"
AAD_NOTES = "https://zenodo.org/api/records/18922642/files/AAD%20Full%20Dataset%20rev1.csv/content"  # split_aad.csv n'a pas les notes des 78 sons de test
EMO_URL = "https://drive.usercontent.google.com/download?id=1cfMgMssDc-ytedcITvM18nzWcBLeoZFz&export=download&confirm=t"
RATINGS = "Emo-Soundscapes/Emo-Soundscapes-Ratings/"


def archive(name, url, page):
    """Le zip, téléchargé (reprise possible) ou déjà posé à la main dans .downloads/."""
    z = DL / name
    if not z.exists():
        DL.mkdir(parents=True, exist_ok=True)
        print(f"Downloading {name} …", flush=True)
        part = DL / (name + ".part")
        if subprocess.run(["curl", "-L", "--fail", "--progress-bar", "-C", "-", "-o", str(part), url]).returncode:
            sys.exit(f"Download failed. Run this again, or get {name} from {page} and put it in {DL}")
        part.rename(z)
    if not zipfile.is_zipfile(z):  # Google Drive répond parfois une page « quota dépassé »
        z.unlink()
        sys.exit(f"{name} is not a zip (the host refused the download). Get it from {page} and put it in {DL}")
    return z


def extraire(zf, names, dossier):
    """Écrit les membres demandés sous leur seul nom de fichier (aucun chemin venu de l'archive)."""
    dossier.mkdir(parents=True, exist_ok=True)
    for n in names:
        (dossier / n.rsplit("/", 1)[-1]).write_bytes(zf.read(n))


def wavs(zf):
    return {
        n.rsplit("/", 1)[-1]: n for n in zf.namelist() if n.lower().endswith(".wav") and not n.startswith("__MACOSX")
    }


def aad():
    out, notes = DATA / "ADD_DataBase" / "resampled_48000", DATA / "ADD_DataBase" / "ratings.csv"
    if not notes.exists():
        notes.parent.mkdir(parents=True, exist_ok=True)
        if subprocess.run(["curl", "-L", "--fail", "-sS", "-o", str(notes), AAD_NOTES]).returncode:
            sys.exit("Download of the AAD ratings failed: run this again.")
    if len(list(out.glob("*.wav"))) >= 780:
        return print("AAD sounds are already here.")
    z = archive("AAD Sounds.zip", AAD_URL, "https://doi.org/10.5281/zenodo.18922641")
    h = hashlib.md5()
    with open(z, "rb") as f:
        while bloc := f.read(1 << 20):
            h.update(bloc)
    if h.hexdigest() != AAD_MD5:
        z.unlink()
        sys.exit("AAD Sounds.zip does not match the checksum published on Zenodo: run this again.")
    with zipfile.ZipFile(z) as zf:
        extraire(zf, wavs(zf).values(), out)
    z.unlink()


def emo():
    base = DATA / "EmoSoundscapes"
    out, notes = base / "resampled_48000", base / "Ratings"
    liste = lambda: [r[0] for r in csv.reader(open(notes / "Valence.csv")) if r and r[0].endswith(".wav")]
    if (notes / "Arousal.csv").exists() and all((out / n).exists() for n in liste()):
        return print("Emo-Soundscapes sounds are already here.")
    z = archive("Emo-Soundscapes.zip", EMO_URL, "https://www.metacreation.net/projects/emo-soundscapes")
    with zipfile.ZipFile(z) as zf:
        extraire(zf, [RATINGS + "Valence.csv", RATINGS + "Arousal.csv", "Emo-Soundscapes/Readme.txt"], notes)
        membres = wavs(zf)
        extraire(
            zf, [membres[n] for n in liste() if not (out / n).exists()], out
        )  # seuls les sons notés ; rien d'écrasé
    z.unlink()


aad()
emo()
if DL.exists() and not any(DL.iterdir()):
    DL.rmdir()
