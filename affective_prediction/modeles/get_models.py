"""get_models.py — downloads the frozen encoders from their publishers, so that nothing third-party is stored in this repository:
the three LAION-CLAP models (Apache-2.0) and EAT (MIT), from Hugging Face. M2D / M2D-CLAP come from NTT: see get_m2d.sh.
Revisions are pinned: everyone gets the files the regressions were fitted with. Run by install.command.
About 2.5 GB are downloaded and 1 GB is kept (of each CLAP, only the audio half is used)."""
import os, shutil, tempfile
from concurrent.futures import ThreadPoolExecutor

from huggingface_hub import hf_hub_download
from transformers import ClapAudioModelWithProjection, ClapFeatureExtractor

MOD = os.path.dirname(os.path.abspath(__file__))
CLAP = {"clap_unfused": ("laion/clap-htsat-unfused", "8fa0f1c6d0433df6e97c127f64b2a1d6c0dcda8a"),
        "larger_clap_general": ("laion/larger_clap_general", "ada0c23a36c4e8582805bb38fec3905903f18b41"),
        "larger_clap_music_and_speech": ("laion/larger_clap_music_and_speech", "195c3a3e68faebb3e2088b9a79e79b43ddbda76b")}
EAT = ("worstchan/EAT-base_epoch30_finetune_AS2M", "60d61e8b2e9e5ba3be6860285de80cb7d625ccbb")   # its code is in eat/ (MIT)
FICHIERS = ("config.json", "preprocessor_config.json", "pytorch_model.bin")


def present(*p):
    return os.path.exists(os.path.join(MOD, *p))


def main():
    clap = [n for n in CLAP if not (present(n, "model.safetensors") and present(n, "preprocessor_config.json"))]
    eat = not present("eat", "model.safetensors")
    if not clap and not eat:
        print("The CLAP and EAT models are already here.")
        return
    tmp = tempfile.mkdtemp(prefix=".dl-", dir=MOD)            # same disk as MOD: the final moves are instantaneous
    try:
        todo = [(*CLAP[n], f, os.path.join(tmp, n)) for n in clap for f in FICHIERS]
        if eat:
            todo.append((*EAT, "model.safetensors", os.path.join(tmp, "eat")))
        with ThreadPoolExecutor(4) as ex:                     # the downloads run side by side
            list(ex.map(lambda t: hf_hub_download(t[0], t[2], revision=t[1], local_dir=t[3]), todo))
        for n in clap:                                        # keep the audio encoder and its projection only
            src, out = os.path.join(tmp, n), os.path.join(tmp, n + "-audio")
            ClapAudioModelWithProjection.from_pretrained(src, use_safetensors=False).save_pretrained(out)
            ClapFeatureExtractor.from_pretrained(src).save_pretrained(out)
            shutil.rmtree(os.path.join(MOD, n), ignore_errors=True)
            os.rename(out, os.path.join(MOD, n))
            shutil.rmtree(src)
            print(f"✓ {n}", flush=True)
        if eat:
            os.replace(os.path.join(tmp, "eat", "model.safetensors"), os.path.join(MOD, "eat", "model.safetensors"))
            print("✓ eat", flush=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
