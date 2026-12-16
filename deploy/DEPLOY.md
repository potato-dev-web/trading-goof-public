# Deploying trading-goof to Oracle Cloud (Always Free)

Result: the bot runs 24/7 on a free Oracle VM as a locked-down system service, restarts on crash, and reports to Slack. Commands marked **(PC)** run in PowerShell on your Windows PC; **(VM)** run on the server over SSH.

Time needed: about 45 minutes, most of it waiting for Oracle.

## 1. Oracle account

1. Sign up at https://www.oracle.com/cloud/free/. A card is needed for identity verification; Always Free resources are not charged.
2. Pick your **home region** carefully, it can't be changed later. Frankfurt (eu-frankfurt-1) or Amsterdam is close to Poland and to many Solana validators and Helius nodes.
3. Recommended: upgrade the account to **Pay As You Go** (Billing > Upgrade). Always Free resources stay free, but Oracle can reclaim *idle* Always Free VMs on free-tier-only accounts (low CPU, network and memory use over 7 days). A copy bot is idle most of the time, so this matters. Set a budget alert at a small amount (Billing > Budgets) as a safety net.

## 2. SSH key **(PC)**

```powershell
ssh-keygen -t ed25519 -f $HOME\.ssh\<your-key-name>
```

Set a passphrase. You'll upload `<your-key-name>.pub` (public) in the next step. Never share the file without `.pub`.

## 3. Create the VM

Console: Compute > Instances > Create instance.

- **Image:** Canonical Ubuntu 24.04.
- **Shape:** Ampere `VM.Standard.A1.Flex`, 1 OCPU, 6 GB RAM (plenty; Always Free allows up to 4 OCPU / 24 GB total).
  If you get "Out of capacity", try another availability domain or retry later; it's common for ARM shapes.
- **Networking:** keep the default new VCN with a public subnet and **public IPv4 address**. Don't enable IPv6 (GMGN's API is IPv4 only).
- **SSH keys:** "Upload public key files", choose `<your-key-name>.pub`.
- Create, wait for "Running", copy the **Public IP address**.

Optional but recommended: Networking > your VCN > Security Lists > Default: change the SSH ingress rule source from `0.0.0.0/0` to your home IP `/32` (only if your home IP is static).

## 4. First login and server setup

**(PC)** copy the setup script and log in:

```powershell
scp -i $HOME\.ssh\<your-key-name> "deploy\setup-server.sh" ubuntu@<PUBLIC_IP>:~/
ssh -i $HOME\.ssh\<your-key-name> ubuntu@<PUBLIC_IP>
```

**(VM)**

```bash
bash setup-server.sh
```

It installs updates and automatic security updates, disables SSH password and root login, enables fail2ban, installs Node.js 24, and creates a `goof` service user and `/opt/trading-goof`. Keep this SSH session open and test a **second** login from the PC before closing it, so a mistake can't lock you out.

## 5. Upload the app

**(PC)** from the project folder. This packs the code without `node_modules`, the local database, keys, secrets or Claude files:

```powershell
tar --exclude=node_modules --exclude=data --exclude=keys --exclude=.claude --exclude=.agents --exclude=.env --exclude=config.yaml -czf $env:TEMP\goof.tgz .
scp -i $HOME\.ssh\<your-key-name> $env:TEMP\goof.tgz ubuntu@<PUBLIC_IP>:~/
scp -i $HOME\.ssh\<your-key-name> .env config.yaml ubuntu@<PUBLIC_IP>:~/
```

**(VM)**

```bash
cd /opt/trading-goof
sudo tar -xzf ~/goof.tgz -C /opt/trading-goof
sudo mv ~/.env ~/config.yaml /opt/trading-goof/
sudo mkdir -p /opt/trading-goof/data
sudo chown -R goof:goof /opt/trading-goof
sudo chmod 600 /opt/trading-goof/.env /opt/trading-goof/config.yaml
sudo -u goof npm ci
sudo -u goof npm test
rm ~/goof.tgz
```

`npm ci` installs the exact versions from `package-lock.json` (supply-chain safety). `npm test` must show `fail 0` before you continue.

## 6. Start the service

**(VM)**

```bash
sudo cp /opt/trading-goof/deploy/trading-goof.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now trading-goof
sudo systemctl status trading-goof
journalctl -u trading-goof -f
```

You should see `watching ...` lines and a "Bot started" message in Slack. `Ctrl+C` leaves the log view; the bot keeps running.

## 7. Daily operation **(VM)**

| Task | Command |
|---|---|
| Live log | `journalctl -u trading-goof -f` |
| Errors in the last day | `journalctl -u trading-goof --since "1 day ago" \| grep -E "ERROR\|WARN"` |
| Report | `cd /opt/trading-goof && sudo -u goof npm run report` |
| Stop new buys (exits keep running) | `sudo -u goof touch /opt/trading-goof/STOP` |
| Stop everything | `sudo -u goof touch /opt/trading-goof/STOP_ALL` |
| Resume | `sudo rm -f /opt/trading-goof/STOP /opt/trading-goof/STOP_ALL` |
| Restart after a config change | `sudo systemctl restart trading-goof` |
| Stop the service | `sudo systemctl stop trading-goof` |

Edit the config with `sudo -u goof nano /opt/trading-goof/config.yaml`, then restart. A bad config stops the bot at startup with a readable error in the log.

## 8. Updating the code

Repeat step 5's `tar` + `scp` of `goof.tgz` (not `.env`/`config.yaml` unless they changed), then **(VM)**:

```bash
sudo systemctl stop trading-goof
sudo tar -xzf ~/goof.tgz -C /opt/trading-goof
sudo chown -R goof:goof /opt/trading-goof
cd /opt/trading-goof && sudo -u goof npm ci && sudo -u goof npm test
sudo systemctl start trading-goof
```

The database in `data/` is kept; schema changes migrate automatically.

## 9. Backups

The only state is `data/bot.db` (trades, positions, history). Weekly copy to your PC **(PC)**:

```powershell
ssh -i $HOME\.ssh\<your-key-name> ubuntu@<PUBLIC_IP> "sudo sqlite3 /opt/trading-goof/data/bot.db '.backup /tmp/bot-backup.db' && sudo chmod 644 /tmp/bot-backup.db"
scp -i $HOME\.ssh\<your-key-name> ubuntu@<PUBLIC_IP>:/tmp/bot-backup.db .\bot-backup.db
```

(Install `sqlite3` once on the VM: `sudo apt-get install -y sqlite3`.)

## 10. Before live trading (later)

- Do **not** upload `keys/` until live mode exists and the key file is encrypted (PLAN.md A3).
- Then: `sudo install -d -o goof -g goof -m 700 /opt/trading-goof/keys`, upload the encrypted key, `chmod 600`, and add `/opt/trading-goof/keys` to nothing else (the service already can't write there, which is what we want).
- Bind only the bot wallet to the GMGN API key, keep its balance small, sweep profits out.
- Check Helius usage on the dashboard after the first days (websocket heartbeat + polling).

## Security summary

- Inbound: SSH only, key-only, no root, fail2ban. Nothing else listens.
- The bot runs as an unprivileged `goof` user with no shell, inside a systemd sandbox that can only write `data/`.
- Secrets (`.env`, `config.yaml`) are readable by `goof` only.
- OS security patches install automatically.
