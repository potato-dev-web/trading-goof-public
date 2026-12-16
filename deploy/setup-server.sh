#!/usr/bin/env bash
# One-time server setup for trading-goof on an Oracle Cloud Ubuntu 24.04 VM (ARM or x86).
# Run as the default "ubuntu" user:  bash setup-server.sh
# Safe to re-run.
set -euo pipefail

APP_DIR=/opt/trading-goof
APP_USER=goof
NODE_MAJOR=24

echo "== 1/6 System updates"
sudo apt-get update -y
sudo DEBIAN_FRONTEND=noninteractive apt-get upgrade -y
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl gnupg unattended-upgrades fail2ban

echo "== 2/6 Automatic security updates"
sudo dpkg-reconfigure -f noninteractive unattended-upgrades

echo "== 3/6 SSH hardening (key login only, no root login)"
sudo tee /etc/ssh/sshd_config.d/99-hardening.conf >/dev/null <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
X11Forwarding no
MaxAuthTries 3
EOF
sudo sshd -t   # validate before reloading so a typo can't lock you out
sudo systemctl reload ssh
sudo systemctl enable --now fail2ban

echo "== 4/6 Node.js ${NODE_MAJOR} (NodeSource apt repository)"
if ! command -v node >/dev/null || [[ "$(node -v)" != v${NODE_MAJOR}.* ]]; then
  sudo install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | sudo gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    | sudo tee /etc/apt/sources.list.d/nodesource.list >/dev/null
  sudo apt-get update -y
  sudo apt-get install -y nodejs
fi
node -v

echo "== 5/6 App user and folder"
if ! id "$APP_USER" >/dev/null 2>&1; then
  sudo useradd --system --create-home --home-dir /var/lib/$APP_USER --shell /usr/sbin/nologin "$APP_USER"
fi
sudo install -d -o "$APP_USER" -g "$APP_USER" -m 0750 "$APP_DIR"

echo "== 6/6 Firewall check"
# Oracle's Ubuntu image ships iptables rules that only accept SSH (22) inbound. Don't add ufw on
# top: the two conflict and can lock you out. Just show the rules for a visual check.
sudo iptables -L INPUT -n --line-numbers | head -20

echo
echo "Done. Next: upload the app to $APP_DIR (see DEPLOY.md step 5)."
