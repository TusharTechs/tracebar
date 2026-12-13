#!/bin/bash
# EC2 first-boot setup for Tracebar. Contains NO secrets.
set -euxo pipefail
dnf -y install nodejs22 || dnf -y install nodejs20 || dnf -y install nodejs
if [ ! -x /usr/bin/node ]; then
  for c in /usr/bin/node-22 /usr/bin/node22 /usr/bin/node-20 /usr/bin/node20; do
    if [ -x "$c" ]; then ln -sf "$c" /usr/bin/node; break; fi
  done
fi
id tracebar >/dev/null 2>&1 || useradd --system --no-create-home --shell /sbin/nologin tracebar
mkdir -p /opt/tracebar
cat > /etc/systemd/system/tracebar.service <<'UNIT'
__UNIT__
UNIT
systemctl daemon-reload
systemctl enable tracebar
