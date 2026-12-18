#!/bin/bash
# lancer.sh — démarre Affective Meter et ouvre le navigateur. Ctrl-C arrête tout.
#
#   http://127.0.0.1:8010/          explorer les nuages, écouter, placer ses sons
#
# Variable : PORT (8010).   PORT=8110 ./lancer.sh
# Sans l'environnement Python (../install.command), seul le visualiseur est servi : pas de « My sounds ».
set -o pipefail   # pas de -u : bash 3.2 (macOS) échoue sur "${tableau[@]}" vide
cd "$(dirname "$0")"

VENV="${ACLAP_VENV:-$HOME/.venvs/p8_local}"
PORT="${PORT:-8010}"
URL="http://127.0.0.1:$PORT"

open_url() { command -v open >/dev/null && open "$1" || xdg-open "$1" 2>/dev/null; }

# le port répond-il ? (python3 : pas de dépendance à curl) — et qui l'occupe ?
port_open() { python3 - "$1" <<'PY'
import socket, sys
with socket.socket() as s:
    sys.exit(0 if s.connect_ex(("127.0.0.1", int(sys.argv[1]))) == 0 else 1)
PY
}
listener() { lsof -tiTCP:"$1" -sTCP:LISTEN 2>/dev/null | head -n1; }

# ── 0. le port est-il libre ? Sinon on s'arrête. Démarrer par-dessus, c'est ouvrir l'ancienne instance
#       en croyant ouvrir la nouvelle (le nouveau serveur, lui, échoue sans bruit).
if port_open "$PORT"; then
  pid="$(listener "$PORT")"
  echo "✗ Le port $PORT est déjà pris${pid:+ (pid $pid : $(ps -o command= -p "$pid" | cut -c1-90))}."
  echo "  → ./quit.command arrête une instance précédente, puis relance ./launch.command"
  echo "  → ou un autre port :  PORT=8110 ./lancer.sh"
  exit 1
fi

# ── 1. le serveur. `exec` : le processus lancé EST le serveur, donc $! le désigne et on peut l'arrêter.
#       (Avec « ( cd x && python … ) & », $! était un sous-shell : Ctrl-C le tuait, le serveur restait.)
if [ -x "$VENV/bin/python" ]; then
  export HF_HUB_OFFLINE=1                # le modèle est dans ../affective_prediction : aucun appel réseau
  ( cd clem_app && exec "$VENV/bin/python" server_local.py --port "$PORT" --host 127.0.0.1 ) &
  SERVER=$!
  echo "▸ Affective Meter   $URL"
else
  python3 -m http.server "$PORT" --bind 127.0.0.1 --directory embeddings_viewer >/dev/null 2>&1 &
  SERVER=$!
  echo "▸ Embeddings seul  $URL   (pas d'environnement Python : lance ../install.command pour « My sounds »)"
fi

# ── 2. ouvrir le navigateur dès que le serveur répond — et seulement s'il est encore en vie
( for _ in $(seq 1 600); do
    kill -0 "$SERVER" 2>/dev/null || exit 1
    port_open "$PORT" && { open_url "$URL/"; exit 0; }
    sleep 1
  done ) &
WAITER=$!

trap 'echo; echo "arrêt…"; kill "$SERVER" "$WAITER" 2>/dev/null; wait "$SERVER" 2>/dev/null; exit 0' INT TERM
echo
echo "(Ctrl-C pour arrêter)"
wait "$SERVER"
code=$?
kill "$WAITER" 2>/dev/null
[ "$code" = 143 ] && { echo "✓ Serveur arrêté."; exit 0; }      # 143 = SIGTERM : c'est quit.command, pas une panne
echo "✗ Le serveur s'est arrêté (code $code) — voir le message juste au-dessus."
exit "$code"
