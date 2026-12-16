#!/bin/bash
# Forced command for the paper-agent SSH key (see install.sh). Root-owned, the agent cannot change it.
# sshd runs THIS and nothing else for that key; the client's command line arrives in SSH_ORIGINAL_COMMAND and is
# passed to the gate as ONE argument (no shell parsing of it anywhere). stdin passes through for set-config.
cd /opt/trading-goof-paper-control || exit 1
exec /usr/bin/sudo -n -u goofpaper /usr/bin/node --import tsx /opt/trading-goof-paper-control/gate.ts "${SSH_ORIGINAL_COMMAND:-}"
