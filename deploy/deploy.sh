#!/usr/bin/env bash
# Build, upload and roll out the current code to the Tracebar EC2 instance.
# Usage: deploy/deploy.sh [--skip-build]
set -euo pipefail
cd "$(dirname "$0")/.."

export AWS_REGION="${AWS_REGION:-us-west-2}"
export AWS_PAGER=""
STATE=deploy/.state
[ -f "$STATE/instance" ] || { echo "run deploy/provision.sh first"; exit 1; }
BUCKET=$(cat "$STATE/bucket")
IID=$(cat "$STATE/instance")
PARAM=/tracebar/TWELVEDATA_API_KEY

# DIST_DIR lets you deploy a prebuilt snapshot (default: build ./dist now).
DIST_DIR="${DIST_DIR:-dist}"
if [ "${1:-}" != "--skip-build" ] && [ "$DIST_DIR" = "dist" ]; then npm run build >/dev/null; fi
[ -f "$DIST_DIR/server.cjs" ] || { echo "$DIST_DIR/server.cjs missing"; exit 1; }

REL=$(date -u +%Y%m%dT%H%M%SZ)-$(git rev-parse --short HEAD 2>/dev/null || echo nogit)
export COPYFILE_DISABLE=1
TAR=$(mktemp -t tracebar).tar.gz
STAGE=$(mktemp -d)
cp -R "$DIST_DIR" "$STAGE/dist"
tar -czf "$TAR" --no-xattrs --no-mac-metadata --exclude='*.map' -C "$STAGE" dist
rm -rf "$STAGE"
aws s3 cp "$TAR" "s3://$BUCKET/releases/$REL.tar.gz" --only-show-errors
rm -f "$TAR"
echo "[deploy] uploaded release $REL"

# Remote script: fetch release, swap /opt/tracebar/dist atomically, refresh env from SSM, restart.
REMOTE=$(cat <<EOF
set -euo pipefail
export AWS_DEFAULT_REGION=$AWS_REGION
cd /opt/tracebar
aws s3 cp s3://$BUCKET/releases/$REL.tar.gz /tmp/release.tgz --only-show-errors
rm -rf /opt/tracebar/releases/$REL && mkdir -p /opt/tracebar/releases/$REL
tar -xzf /tmp/release.tgz -C /opt/tracebar/releases/$REL && rm -f /tmp/release.tgz
chown -R root:root /opt/tracebar/releases/$REL && chmod -R a+rX /opt/tracebar/releases/$REL
ln -sfn /opt/tracebar/releases/$REL/dist /opt/tracebar/dist.new && mv -Tf /opt/tracebar/dist.new /opt/tracebar/dist
umask 077
V=\$(aws ssm get-parameter --name $PARAM --with-decryption --query Parameter.Value --output text 2>/dev/null || true)
if [ -n "\$V" ]; then printf 'TWELVEDATA_API_KEY=%s\n' "\$V" > /etc/tracebar.env.tmp && mv -f /etc/tracebar.env.tmp /etc/tracebar.env; fi
unset V
chmod 600 /etc/tracebar.env 2>/dev/null || true
systemctl restart tracebar
for i in \$(seq 1 20); do curl -fsS localhost:8080/healthz && exit 0; sleep 1; done
journalctl -u tracebar -n 40 --no-pager; exit 1
EOF
)
PARAMS=$(python3 -c 'import json,sys; print(json.dumps({"commands": sys.stdin.read().splitlines()}))' <<<"$REMOTE")
CMD=$(aws ssm send-command --instance-ids "$IID" --document-name AWS-RunShellScript --comment "tracebar deploy $REL" \
  --parameters "$PARAMS" --query Command.CommandId --output text)
echo "[deploy] ssm command $CMD"
for i in $(seq 1 60); do
  ST=$(aws ssm get-command-invocation --command-id "$CMD" --instance-id "$IID" --query Status --output text 2>/dev/null || echo Pending)
  case "$ST" in Success|Failed|Cancelled|TimedOut) break ;; esac
  sleep 2
done
aws ssm get-command-invocation --command-id "$CMD" --instance-id "$IID" --query '[Status,StandardOutputContent,StandardErrorContent]' --output text | tail -n 30
[ "$ST" = "Success" ] || exit 1
# Keep the last 5 releases on S3 is not enforced; lifecycle rule could be added.
[ -f "$STATE/domain" ] && echo "[deploy] live at https://$(cat "$STATE/domain")"
