#!/bin/bash
# Double-clic : arrête le serveur.
exec "$(dirname "$0")/kill" "$@"
