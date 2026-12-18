#!/bin/bash
# Downloads the M2D / M2D-CLAP weights and loader from NTT's own release page. They cannot be redistributed (see LICENCES.txt),
# so they are not in this repository: each user fetches them from NTT after accepting NTT's licence.
set -e
cd "$(dirname "$0")"
BASE="${M2D_BASE:-https://github.com/nttcslab/m2d/releases/download/v0.3.0}"
CODE="${M2D_CODE:-https://raw.githubusercontent.com/nttcslab/m2d/master/examples/portable_m2d.py}"
A=m2d_vit_base-80x1001p16x16-221006-mr7_as_46ab246d; B=m2d_clap_vit_base-80x1001p16x16-240128_AS-FT_enconly
if [ -f m2d/$A/weights_ep69it3124-0.47929.pth ] && [ -f m2d/$B/weights_ep67it3124-0.48558.pth ] && [ -f m2d/portable_m2d.py ]; then
  echo "M2D is already here."; exit 0
fi
echo "M2D and M2D-CLAP belong to NTT: non-commercial evaluation licence, no redistribution."
echo "  https://github.com/nttcslab/m2d/blob/master/LICENSE.pdf"
echo "They are downloaded from NTT's own release page (2 files of about 320 MB)."
read -p "I have read NTT's licence and accept it. Download now? [y/N] " ok
case "$ok" in y|Y) ;; *) echo "Skipped: the model cannot start without M2D."; exit 1;; esac
mkdir -p m2d && cd m2d
for z in $A $B; do curl -fL --progress-bar -o "$z.zip" "$BASE/$z.zip" && unzip -q -o "$z.zip" && rm "$z.zip"; done
curl -fsL -o portable_m2d.py "$CODE"
echo "✓ M2D downloaded."
