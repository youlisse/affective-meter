# Affective Meter

A project of [IRCAM](https://www.ircam.fr/).

Drop a sound, get its predicted **valence** (unpleasant ↔ pleasant) and **arousal** (calm ↔ excited), plus its
**embedding**: the outputs of six frozen audio encoders (three LAION-CLAP, M2D-CLAP, M2D, EAT), each scaled to unit norm and concatenated
(9,984 numbers; the first 512 are CLAP alone). Three ways to use it:

| | |
|---|---|
| **Online page** (test version) | [youlisse.github.io/affective-meter](https://youlisse.github.io/affective-meter/) — nothing to install: a **light model** (CLAP + one KRR, 512-D embedding) runs in your browser and your sounds are never uploaded |
| **Web page on your Mac** | the **full model**, served by a small local server |
| **Max for Live** | the same page and full model as a device in Ableton Live |

![Sounds placed where the model predicts them, coloured by their angle in the valence / arousal plane](img/predicted.png)

![Sounds arranged by similarity (UMAP of their embeddings), with the settings and the listening effects open](img/effects.png)

![Light theme: the sounds coloured by group](img/similarity-light.png)

## Install

Nothing to install for the [online page](https://youlisse.github.io/affective-meter/). The steps below give you the **full model** on your Mac,
for the web page alone (Ableton is not needed) or also for the Max for Live device.

You need a Mac with **Apple silicon**, **Python 3.10+**, about 5 GB of free disk (8 GB with the reference sound sets) and 3 GB of free memory. For the device only: **Ableton Live 12** with
Max for Live. Windows and Intel Macs are not set up.

1. Get the project (**Code → Download ZIP** on this page, or `git clone https://github.com/youlisse/affective-meter.git`) and put the folder where it
   will stay: the Live device remembers its path.
2. Double-click **`install.command`** once (right-click → Open if macOS refuses). With internet this one time, it:
   - creates the Python environment `~/.venvs/p8_local` and installs the libraries;
   - downloads the three LAION-CLAP models and EAT from Hugging Face (about 2.5 GB, 1 GB kept);
   - downloads M2D and M2D-CLAP from NTT's release page (0.65 GB) after you accept NTT's
     [evaluation licence](https://github.com/nttcslab/m2d/blob/master/LICENSE.pdf) (answer `y`);
   - offers the two **reference sound sets** (optional, answer `y`): downloads them from their authors and places their sounds on the map
     (about 1 GB and 15 minutes more). You can also run `install.command` again later to add them;
   - builds the Live device `max-for-live/Affective-Meter.amxd`, if Ableton Live is installed.

   Wait for `✓ Done`. This repository contains only Affective Meter: no third-party model is stored here.

### Web page

Double-click **`web/launch.command`**: the server starts and the page opens at http://127.0.0.1:8010/. Drop your sounds (WAV, MP3, FLAC, OGG, AIFF)
or folders on it. To stop: **`web/quit.command`**, or Ctrl-C in the Terminal window. Everything stays on your computer.

### Max for Live

Drag **`max-for-live/Affective-Meter.amxd`** onto a MIDI track. The device starts the local server by itself and shows the page. To load your
sounds, use **Add folder…** in the device (drag and drop does not work inside Live). If you move the project folder, run `install.command` again.
The device has not been tested outside the author's machine.

## The model

The full system of the paper, on six frozen audio encoders ([LAION-CLAP](https://github.com/LAION-AI/CLAP) ×3, [M2D-CLAP and M2D](https://github.com/nttcslab/m2d), [EAT](https://github.com/cwx-worst-one/EAT)):

- **8 cosine-kernel ridge regressions** (KRR), fitted on 702 rated sounds of the Affective Audio Dataset (non-musical, non-vocal): one on all the layers of
  each encoder, plus two on the pre-projection output of two CLAP models. Their predictions are averaged;
- a **caption bank**: 82 k AudioCaps / Clotho captions, each rated once by an LLM from its text alone. For a sound, the notes of the 20 captions
  closest to it in CLAP space are averaged and combined with the fusion. No LLM runs at prediction time;
- an **edge correction**: a KRR shrinks its predictions towards the mean, so they are stretched back towards the ratings of the same rank,
  more when the 20 nearest training sounds disagree.

Spearman correlation with human ratings (valence / arousal), sounds at their original level:

| Sounds | n | Valence | Arousal |
|---|---|---|---|
| AAD test, never seen in training | 78 | 0.83 | 0.88 |
| EmoSoundscapes | 1213 | 0.77 | 0.80 |

Sounds you bring are brought to −23 LUFS first and only their first 10 seconds are analysed (about 0.01 lower on AAD test). It is a *prediction*, not a
measurement: for your own sounds there is no human label to compare with. `affective_prediction/` holds the model and `predict.py`.
The online test page runs a lighter model, one CLAP-based KRR plus the same two steps (0.80 / 0.84 on AAD test).

## What is not here

- **The reference sound sets**: no audio is stored here or on the online page. `install.command` can download them from their authors:
  [AAD](https://doi.org/10.5281/zenodo.18922641) (Ridley et al., CC BY-SA 4.0 on Zenodo; the authors claim no copyright on the sounds, which come from the
  BBC Sound Effects library: non-commercial, personal or research use) and [Emo-Soundscapes](https://www.metacreation.net/projects/emo-soundscapes)
  (Fan, Thorogood and Pasquier 2017, Creative Commons clips).
- **The six audio encoders**: they belong to their authors; `install.command` downloads them from their publishers.
- **The built online page** (`site/`) lives on the `gh-pages` branch.
- Old models and a few legacy files.

## Credits

[CLAP](https://github.com/LAION-AI/CLAP) (LAION), [M2D and M2D-CLAP](https://github.com/nttcslab/m2d) (NTT), [EAT](https://github.com/cwx-worst-one/EAT),
the Affective Audio Dataset, EmoSoundscapes, AudioCaps and Clotho.
