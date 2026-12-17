#!/usr/bin/env bash
# Runs one scripted demo step (demo/steps/<name>*.js) against the running presenter: `bash demo/step.sh next`, `bash demo/step.sh 04`.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
socket=$(cat "$here/../.present-session.control")
file=$(ls "$here"/steps/"$1"*.js | head -1)
python3 "$here/../tools/present-local-app/scripts/control.py" "$socket" < "$file"
