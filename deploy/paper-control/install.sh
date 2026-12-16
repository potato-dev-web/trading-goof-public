#!/usr/bin/env bash
# Installs the restricted agent channel on the PAPER VM only. Run as the ubuntu user, from a folder holding
# gate.ts guard.ts gate.sh pin.sh:   bash install.sh <that folder> <agent public key file>
# Safe to re-run. It never touches the live bot; it refuses to run anywhere but the paper VM.
set -euo pipefail

[ "$(hostname)" = "trading-goof-paper" ] || { echo "refusing: this is not the paper VM (hostname $(hostname))"; exit 3; }
SRC=${1:?folder with gate.ts guard.ts gate.sh pin.sh}
PUB=${2:?agent public key file}
APP=/opt/trading-goof-paper
CTL=/opt/trading-goof-paper-control
STATE=$APP/experiment-state
AGENT=pagent

sudo test -d "$APP" || { echo "missing $APP"; exit 1; }
for f in gate.ts guard.ts gate.sh pin.sh; do test -f "$SRC/$f" || { echo "missing $SRC/$f"; exit 1; }; done

echo "== 1. agent user (no password; only the restricted key can log in)"
id "$AGENT" >/dev/null 2>&1 || sudo useradd --create-home --shell /bin/bash "$AGENT"
sudo passwd -l "$AGENT" >/dev/null

echo "== 2. control dir, root-owned: neither the bot user nor the agent can change the rules"
sudo install -d -o root -g root -m 755 "$CTL"
sudo install -o root -g root -m 644 "$SRC/gate.ts" "$CTL/gate.ts"
sudo install -o root -g root -m 644 "$SRC/guard.ts" "$CTL/guard.ts"
sudo install -o root -g root -m 755 "$SRC/gate.sh" "$CTL/gate.sh"
sudo install -o root -g root -m 755 "$SRC/pin.sh" "$CTL/pin.sh"
echo '{"type":"module"}' | sudo tee "$CTL/package.json" >/dev/null
sudo ln -sfn "$APP/node_modules" "$CTL/node_modules"
if ! sudo test -f "$CTL/STOP_DATE"; then echo 2026-11-27 | sudo tee "$CTL/STOP_DATE" >/dev/null; fi
if ! sudo test -f "$CTL/LATENCY_FLOOR_MS"; then
  printf '1500\n# Owner-controlled. First line = lowest simulated order delay (ms) the agents may set.\n# Change only after a latency reduction is proven on the LIVE order path, then re-run pin.sh.\n' | sudo tee "$CTL/LATENCY_FLOOR_MS" >/dev/null
fi
sudo chmod 644 "$CTL/STOP_DATE" "$CTL/LATENCY_FLOOR_MS"

echo "== 3. state dir (bot user): restarts.log, changes.log, HALT, config backups"
sudo install -d -o goofpaper -g goofpaper -m 700 "$STATE"

echo "== 4. sudoers (validated before install)"
tmp=$(mktemp)
cat > "$tmp" <<EOF
# The agent key may run the gate as the bot user, nothing else.
$AGENT ALL=(goofpaper) NOPASSWD: /usr/bin/node --import tsx $CTL/gate.ts *
# The bot user may start/stop only its own service (used by the gate; blocked inside the service sandbox).
goofpaper ALL=(root) NOPASSWD: /usr/bin/systemctl start trading-goof-paper, /usr/bin/systemctl stop trading-goof-paper
EOF
sudo visudo -cf "$tmp"
sudo install -o root -g root -m 440 "$tmp" /etc/sudoers.d/trading-goof-paper-control
rm -f "$tmp"

echo "== 5. authorized key: forced command, no shell, no pty, no forwarding; root-owned so the agent cannot edit it"
KEY=$(head -n 1 "$PUB")
case "$KEY" in ssh-ed25519\ *) ;; *) echo "not an ed25519 public key"; exit 1;; esac
sudo install -d -o root -g root -m 755 "/home/$AGENT/.ssh"
echo "restrict,command=\"$CTL/gate.sh\" $KEY" | sudo tee "/home/$AGENT/.ssh/authorized_keys" >/dev/null
sudo chown root:root "/home/$AGENT/.ssh/authorized_keys"
sudo chmod 644 "/home/$AGENT/.ssh/authorized_keys"

echo
echo "Installed. Rules files in $CTL; the owner still has to run: sudo $CTL/pin.sh <charter sha256>"
