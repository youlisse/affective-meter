#!/bin/bash
# Affective Meter: installs everything for the local web page and the Max for Live device (once, internet needed).
# Python environment in ~/.venvs/p8_local (web/lancer.sh and the device look for it there); the encoders come from their publishers.
cd "$(dirname "$0")"
VENV="${ACLAP_VENV:-$HOME/.venvs/p8_local}"
fail() { echo "✗ $1"; read -p "Press Enter to close."; exit 1; }
PY=""
for c in python3.13 python3.12 python3.11 python3.10 python3; do      # torch 2.9 needs Python >= 3.10 (Apple's python3 is 3.9)
  if command -v $c >/dev/null 2>&1 && $c -c 'import sys; sys.exit(sys.version_info < (3, 10))'; then PY=$c; break; fi
done
[ -n "$PY" ] || fail "Python 3.10 or newer is required (brew install python@3.13, or python.org). Install it, then run this again."

echo "== 1/4  Python environment: $VENV"
"$PY" -m venv "$VENV" && "$VENV/bin/python" -m pip install -q --upgrade pip && "$VENV/bin/python" -m pip install -r web/requirements.txt \
  || fail "The libraries could not be installed."

echo "== 2/4  Models, from their publishers: about 2.5 GB from Hugging Face, then 0.65 GB from NTT (1.7 GB kept)"
"$VENV/bin/python" affective_prediction/modeles/get_models.py || fail "Download failed (internet connection?). Run this again."
bash affective_prediction/modeles/get_m2d.sh || fail "The model cannot run without M2D: run this again and accept NTT's licence (see affective_prediction/modeles/LICENCES.txt)."

echo "== 3/4  Checking that the model loads"
HF_HUB_OFFLINE=1 "$VENV/bin/python" -c "import sys; sys.path.insert(0, 'affective_prediction'); import predict" >/dev/null 2>&1 \
  || fail "The model did not load. Run web/launch.command from a Terminal to see why."

echo "== 4/4  Max for Live device"
if out=$("$VENV/bin/python" max-for-live/make_amxd.py max-for-live/Affective-Meter.amxd 2>&1); then
  echo "   Created max-for-live/Affective-Meter.amxd: drag it onto a MIDI track in Live."
else
  echo "   Not created: $(echo "$out" | tail -1)"
  echo "   The web page works without it."
fi
echo "✓ Done. Web page: double-click web/launch.command"
read -p "Press Enter to close."
