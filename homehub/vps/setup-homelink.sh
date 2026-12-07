#!/usr/bin/env bash
#
# VPS side of the home link, run as whitelight (ssh vps 'bash -s' < this file).
#
# Appends ONE restricted authorized_keys line for a home machine's homelink
# key (the ThinkPad by default; the M1 via HOMELINK_PORT=12223
# HOMELINK_COMMENT=homelink-m1 HOMELINK_PUBKEY=...).
# The VPS has no root access for us (no sudo, PermitRootLogin no, fail2ban
# active), so instead of a dedicated tunnel user we lock the key down under
# the existing whitelight account:
#
#   command="/bin/false"          no shell, ever
#   restrict                      no agent/X11/PTY forwarding, the base set
#   port-forwarding               re-allow -R/-L (restrict drops it)...
#   permitlisten=127.0.0.1:<port> ...but only for the home-link reverse port
#   permitopen=127.0.0.1:1        direct forwards only to a dead port
#
# No sudo, no sshd_config changes, additive only: existing lines are kept.
# Idempotent — safe to re-run.

set -euo pipefail

HOMELINK_PORT="${HOMELINK_PORT:-12222}"
HOMELINK_COMMENT="${HOMELINK_COMMENT:-homelink}"
HOMELINK_PUBKEY="${HOMELINK_PUBKEY:-ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILNPSMtyF5MTEGLL+STJkVybINS2V5zuLuS5AlfzUaXw}"
case "$HOMELINK_PUBKEY" in
    ssh-*) ;;
    *) echo "HOMELINK_PUBKEY must be an ssh public key (type and base64)" >&2; exit 2 ;;
esac
HOMELINK_KEY="command=\"/bin/false\",restrict,port-forwarding,permitlisten=\"127.0.0.1:${HOMELINK_PORT}\",permitopen=\"127.0.0.1:1\" ${HOMELINK_PUBKEY} ${HOMELINK_COMMENT}"

mkdir -p ~/.ssh
chmod 700 ~/.ssh
touch ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys

if grep -q " ${HOMELINK_COMMENT}$" ~/.ssh/authorized_keys; then
    echo "${HOMELINK_COMMENT} line already present; nothing to do"
else
    printf '%s\n' "$HOMELINK_KEY" >> ~/.ssh/authorized_keys
    echo "appended ${HOMELINK_COMMENT} line"
fi
