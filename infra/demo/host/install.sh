#!/bin/bash
# Runs once, when the server is first created. It never creates or changes a database.
set -euo pipefail
umask 077
dnf install -y docker nginx jq openssl util-linux
install -d -m 0700 /var/lib/aptura
cat >/etc/docker/daemon.json <<'JSON'
{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"},"live-restore":true}
JSON
install -d /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=200M\nMaxRetentionSec=3day\n' \
  >/etc/systemd/journald.conf.d/aptura.conf
cat >/etc/systemd/system/aptura-credentials.service <<'UNIT'
[Unit]
After=network-online.target
[Service]
Type=oneshot
ExecStart=/opt/aptura/credentials.sh
UNIT
cat >/etc/systemd/system/aptura-credentials.timer <<'UNIT'
[Timer]
OnBootSec=30s
OnUnitActiveSec=15min
[Install]
WantedBy=timers.target
UNIT
systemctl restart systemd-journald
systemctl daemon-reload
systemctl enable --now docker aptura-credentials.timer
