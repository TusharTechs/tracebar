#!/usr/bin/env bash
# Remove every AWS resource created by deploy/provision.sh.
# CloudFront must be disabled and fully deployed before it can be deleted (~5-15 min).
set -euo pipefail
cd "$(dirname "$0")/.."
export AWS_REGION="${AWS_REGION:-us-west-2}"
export AWS_PAGER=""
STATE=deploy/.state
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUCKET="tracebar-deploy-${ACCOUNT}-${AWS_REGION}"
log() { echo "[teardown] $*"; }

# CloudFront
DIST=$(aws cloudfront list-distributions --query "DistributionList.Items[?Comment=='tracebar'].Id | [0]" --output text)
if [ "$DIST" != "None" ] && [ -n "$DIST" ]; then
  TMP=$(mktemp)
  aws cloudfront get-distribution-config --id "$DIST" > "$TMP"
  ETAG=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['ETag'])" "$TMP")
  ENABLED=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['DistributionConfig']['Enabled'])" "$TMP")
  if [ "$ENABLED" = "True" ]; then
    python3 - "$TMP" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))['DistributionConfig']; d['Enabled'] = False
json.dump(d, open(sys.argv[1], 'w'))
PY
    aws cloudfront update-distribution --id "$DIST" --if-match "$ETAG" --distribution-config "file://$TMP" >/dev/null
    log "disabled distribution $DIST; waiting for deployment"
  fi
  rm -f "$TMP"
  aws cloudfront wait distribution-deployed --id "$DIST"
  ETAG=$(aws cloudfront get-distribution-config --id "$DIST" --query ETag --output text)
  aws cloudfront delete-distribution --id "$DIST" --if-match "$ETAG"
  log "deleted distribution $DIST"
fi

# EC2
IIDS=$(aws ec2 describe-instances --filters Name=tag:Project,Values=tracebar Name=instance-state-name,Values=pending,running,stopping,stopped --query 'Reservations[].Instances[].InstanceId' --output text)
if [ -n "$IIDS" ]; then
  aws ec2 terminate-instances --instance-ids $IIDS >/dev/null
  aws ec2 wait instance-terminated --instance-ids $IIDS
  log "terminated $IIDS"
fi

# Security group
SG=$(aws ec2 describe-security-groups --filters Name=group-name,Values=tracebar-origin --query 'SecurityGroups[0].GroupId' --output text)
if [ "$SG" != "None" ] && [ -n "$SG" ]; then aws ec2 delete-security-group --group-id "$SG"; log "deleted $SG"; fi

# IAM
if aws iam get-instance-profile --instance-profile-name tracebar-ec2 >/dev/null 2>&1; then
  aws iam remove-role-from-instance-profile --instance-profile-name tracebar-ec2 --role-name tracebar-ec2 || true
  aws iam delete-instance-profile --instance-profile-name tracebar-ec2
fi
if aws iam get-role --role-name tracebar-ec2 >/dev/null 2>&1; then
  aws iam delete-role-policy --role-name tracebar-ec2 --policy-name tracebar-app || true
  aws iam detach-role-policy --role-name tracebar-ec2 --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore || true
  aws iam delete-role --role-name tracebar-ec2
  log "deleted IAM role/profile"
fi

# SSM parameter
aws ssm delete-parameter --name /tracebar/TWELVEDATA_API_KEY 2>/dev/null && log "deleted SSM parameter" || true

# S3 bucket
if aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null; then
  aws s3 rm "s3://$BUCKET" --recursive --only-show-errors
  aws s3api delete-bucket --bucket "$BUCKET"
  log "deleted bucket $BUCKET"
fi
rm -rf "$STATE"
log "done"
