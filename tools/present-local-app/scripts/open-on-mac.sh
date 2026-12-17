#!/usr/bin/env bash
set -eu
if [[ ${1:-} == --session ]]; then
  session=${2:?Supply the shared session file}
  if [[ ! -r $session ]]; then
    echo "Start the presenter in the VM to create $session" >&2
    exit 1
  fi
  { IFS= read -r instance && IFS= read -r viewer; } < "$session"
  set -- "$instance" "$viewer" "${3:-auto}"
fi
instance=${1:?Supply the Lima instance name}
viewer=${2:?Supply the guest viewer URL}
port=${3:-auto}
if [[ $port == auto ]]; then
  port=$(python3 - <<'PYPORT'
import socket

with socket.socket() as probe:
    probe.bind(("127.0.0.1", 0))
    print(probe.getsockname()[1])
PYPORT
)
fi
if [[ ! $viewer =~ ^http://127\.0\.0\.1:([0-9]+)/([a-f0-9]+)/$ ]]; then
  echo "Expected the loopback URL printed by the presenter" >&2
  exit 1
fi
guest_port=${BASH_REMATCH[1]}
url="http://127.0.0.1:$port/${BASH_REMATCH[2]}/"
config=$(limactl ls --format='{{.SSHConfigFile}}' "$instance")
if [[ ! -r $config ]]; then
  echo "Lima SSH configuration unavailable for $instance" >&2
  exit 1
fi
ssh -T -F "$config" -S none -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 \
  -N -L "127.0.0.1:$port:127.0.0.1:$guest_port" "lima-$instance" &
tunnel=$!
trap 'kill "$tunnel" 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM
for ((i=0;i<40;i++)); do
  kill -0 "$tunnel" || exit 1
  if curl --noproxy '*' --max-time 3 -fsS "${url}frame" -o /dev/null 2>/dev/null; then
    echo "Live browser at $url (Ctrl-C closes the tunnel)"
    open "$url"
    wait "$tunnel"
    exit
  fi
  sleep .25
done
echo "Viewer frame unavailable through $instance on port $port" >&2
exit 1
