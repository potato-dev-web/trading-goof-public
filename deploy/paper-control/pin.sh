#!/usr/bin/env bash
# OWNER step, on the paper VM:  sudo /opt/trading-goof-paper-control/pin.sh <sha256 of the agents' CHARTER.md>
# Freezes the current paper config.yaml as the baseline the agents may deviate from only within the tunable
# ranges, and records the charter hash. Until this has been run, the gate refuses every change and start.
# Re-run it after you change the charter, LATENCY_FLOOR_MS or the baseline on purpose.
set -euo pipefail

[ "$(hostname)" = "trading-goof-paper" ] || { echo "refusing: this is not the paper VM"; exit 3; }
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
HASH=${1:?sha256 of CHARTER.md}
[[ "$HASH" =~ ^[0-9a-f]{64}$ ]] || { echo "that is not a sha256 hash"; exit 1; }
APP=/opt/trading-goof-paper
CTL=/opt/trading-goof-paper-control

# Keep the old pins so a failed check can roll back.
for f in baseline.config.yaml CHARTER.sha256; do [ -f "$CTL/$f" ] && cp -p "$CTL/$f" "$CTL/$f.prev" || true; done
install -o root -g root -m 644 "$APP/config.yaml" "$CTL/baseline.config.yaml"
echo "$HASH" > "$CTL/CHARTER.sha256"
chmod 644 "$CTL/CHARTER.sha256"

# Verify as the service user, exactly as the agents' key would run it.
out=$(sudo -u goofpaper bash -c "cd $CTL && /usr/bin/node --import tsx gate.ts status")
if ! echo "$out" | grep -q '^guard: OK'; then
  echo "$out"
  for f in baseline.config.yaml CHARTER.sha256; do
    if [ -f "$CTL/$f.prev" ]; then mv "$CTL/$f.prev" "$CTL/$f"; else rm -f "$CTL/$f"; fi
  done
  echo "PIN FAILED: the current config breaks a rule, previous pins restored."
  exit 1
fi
rm -f "$CTL/baseline.config.yaml.prev" "$CTL/CHARTER.sha256.prev"
echo "$out" | grep -E '^(delay floor|charter pinned|guard|experiment ends)'
echo "Pinned."
