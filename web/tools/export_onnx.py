#!/usr/bin/env python3
"""export_onnx.py — le modèle entier (spectrogramme + CLAP + KRR) en un fichier ONNX, pour le faire tourner dans le navigateur.
Entrée : 480 000 échantillons (10 s à 48 kHz, déjà à -23 LUFS, complétés comme le fait CLAP). Sorties : (valence, arousal) du KRR SANS la correction des bords,
embedding 512-D, cosinus aux 702 sons appris (la banque de légendes et la correction, predict.empiler() et predict.corriger(), sont refaites en JS par local.js à partir de l'embedding et de ces cosinus).
Vérifie ensuite sur quelques sons que le fichier donne les mêmes chiffres que predict.py.

    HF_HUB_OFFLINE=1 ~/.venvs/p8_local/bin/python tools/export_onnx.py sortie.onnx      # il faut : pip install onnx onnxruntime
"""
import glob, pathlib, sys, warnings
import numpy as np, torch
import torch.nn.functional as F

warnings.filterwarnings("ignore")
WEB = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(WEB.parent / "affective_prediction"))
import predict as P

N = P.FE.nb_max_samples                                   # 480 000


class Tout(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.clap = P.ENC.cpu().eval()
        n = P.FE.fft_window_size                          # le spectrogramme de ClapFeatureExtractor, écrit comme une convolution
        t = np.arange(n)
        win = 0.5 - 0.5 * np.cos(2 * np.pi * t / n)
        ang = 2 * np.pi * np.outer(np.arange(n // 2 + 1), t) / n
        buf = lambda nom, x: self.register_buffer(nom, torch.tensor(np.asarray(x), dtype=torch.float32))
        buf("dft", np.concatenate([np.cos(ang) * win, np.sin(ang) * win])[:, None, :])
        buf("mel", P.FE.mel_filters_slaney)
        for i, mu in enumerate(P.MU_L):
            buf(f"mu{i}", mu)
        for nom in ("mu", "Z", "alpha", "ym"):
            buf(nom, P.M[nom])
        self.gamma = float(P.M["gamma"])

    def forward(self, wav):                               # [1, N]
        n = P.FE.fft_window_size
        y = F.conv1d(F.pad(wav[:, None, :], (n // 2, n // 2), mode="reflect"), self.dft, stride=P.FE.hop_length)
        puissance = y[:, : n // 2 + 1] ** 2 + y[:, n // 2 + 1 :] ** 2
        logmel = 10 * torch.log10(torch.clamp(puissance.transpose(1, 2) @ self.mel, min=1e-10))
        o = self.clap.audio_model(input_features=logmel[:, None], output_hidden_states=True)
        emb = F.normalize(self.clap.audio_projection(o.pooler_output), dim=-1)
        couches = [h.mean((-2, -1)) for h in o.hidden_states] + [o.pooler_output, emb]       # comme predict.couches
        parts = [F.normalize(h.half().float() - getattr(self, f"mu{i}"), dim=-1) for i, h in enumerate(couches)]
        v = F.normalize(torch.cat(parts, -1) / len(parts) ** 0.5 - self.mu, dim=-1)
        cs = v @ self.Z.T
        k = torch.exp(self.gamma * (cs - 1))
        return (k @ self.alpha + self.ym)[0], emb[0], cs[0]


def completer(w):
    """repeatpad de CLAP : le son répété autant de fois qu'il tient dans 10 s, puis du silence."""
    if len(w) < N:
        w = np.tile(w, N // len(w))
        w = np.pad(w, (0, N - len(w)))
    return w[:N].astype(np.float32)


if __name__ == "__main__":
    sortie = pathlib.Path(sys.argv[1])
    torch.onnx.export(Tout().eval(), (torch.randn(1, N) * 0.05,), str(sortie), input_names=["wav"], output_names=["va", "embedding", "cos"],
                      opset_version=17, dynamo=False)
    print(f"écrit : {sortie} ({sortie.stat().st_size / 1e6:.0f} Mo)")

    import onnxruntime
    sess = onnxruntime.InferenceSession(str(sortie), providers=["CPUExecutionProvider"])
    ecart = 0.0
    for jeu in ("ADD_DataBase", "EmoSoundscapes"):
        for f in sorted(glob.glob(str(WEB / "embeddings_viewer/datasets" / jeu / "resampled_48000/*.wav")))[:5]:
            w = P.charger(f)
            va, emb, _ = P.analyser(w, brut=True)
            va2, emb2, _ = sess.run(None, {"wav": completer(w)[None]})
            ecart = max(ecart, np.abs(va - va2).max())
            assert np.dot(emb, emb2) > 0.999, f
    print(f"15 sons : écart maximal valence / arousal (sans correction) entre ONNX et predict.py = {ecart:.5f}")
    assert ecart < 0.01
