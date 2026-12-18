#!/bin/bash
# The installer is at the root of the project (it also downloads the models and builds the Max for Live device).
exec "$(dirname "$0")/../install.command" "$@"
