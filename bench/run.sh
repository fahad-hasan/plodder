#!/bin/zsh
# Runs bench.py from the Mac against the PC's model server, through an SSH tunnel.
set -e
# BENCH_PC_PORT picks the server on the PC: 8890 = Strata (stack.json's models; default). Local port = 10000 + it.
# Results stay on the Mac in bench/results (git-ignored); on the PC, bench/run.ps1 writes to data\bench.
PCPORT="${BENCH_PC_PORT:-8890}"; LPORT=$((10000 + PCPORT))
pgrep -f "ssh.*$LPORT:127.0.0.1:$PCPORT" >/dev/null || ssh -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -f -N -L "$LPORT:127.0.0.1:$PCPORT" pc
export BENCH_BASE="http://127.0.0.1:$LPORT/v1"
export UNSLOTH_KEY=none   # Strata's profile serves without a key, on 127.0.0.1 only
exec python3 -B "$(dirname "$0")/${BENCH_SCRIPT:-bench.py}" "$@"
