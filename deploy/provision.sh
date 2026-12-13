#!/usr/bin/env bash
# Provision Tracebar on AWS: S3 artifact bucket, SSM secret, IAM role,
# security group (CloudFront-only), EC2 t4g.micro, CloudFront distribution.
# Idempotent-ish: reuses resources found by name/tag. State in deploy/.state/.
set -euo pipefail
cd "$(dirname "$0")/.."

export AWS_REGION="${AWS_REGION:-us-west-2}"
export AWS_PAGER=""
STATE=deploy/.state
mkdir -p "$STATE"
TAG='Key=Project,Value=tracebar'
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUCKET="tracebar-deploy-${ACCOUNT}-${AWS_REGION}"
PARAM=/tracebar/TWELVEDATA_API_KEY
ROLE=tracebar-ec2
PROFILE=tracebar-ec2
SG_NAME=tracebar-origin
save() { echo "$2" > "$STATE/$1"; }
log() { echo "[provision] $*"; }

# ---- S3 artifact bucket (private) ----
if ! aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null; then
  log "creating bucket $BUCKET"
  aws s3api create-bucket --bucket "$BUCKET" --create-bucket-configuration LocationConstraint="$AWS_REGION" >/dev/null
fi
aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-encryption --bucket "$BUCKET" --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
aws s3api put-bucket-tagging --bucket "$BUCKET" --tagging 'TagSet=[{Key=Project,Value=tracebar}]'
save bucket "$BUCKET"

# ---- API key -> SSM SecureString (never printed) ----
if [ -f .env ] && grep -q '^TWELVEDATA_API_KEY=' .env; then
  KEYVAL=$(sed -n 's/^TWELVEDATA_API_KEY=//p' .env | head -n1 | tr -d '\r"'"'")
  if [ -n "$KEYVAL" ]; then
    if aws ssm get-parameter --name "$PARAM" >/dev/null 2>&1; then
      aws ssm put-parameter --name "$PARAM" --type SecureString --overwrite --value "$KEYVAL" >/dev/null
    else
      aws ssm put-parameter --name "$PARAM" --type SecureString --tier Standard --value "$KEYVAL" --tags "$TAG" >/dev/null
    fi
    log "SSM parameter $PARAM stored (value not shown)"
  fi
  unset KEYVAL
else
  log "WARNING: no TWELVEDATA_API_KEY in .env; SSM parameter not updated"
fi

# ---- IAM role + instance profile ----
if ! aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  log "creating IAM role $ROLE"
  aws iam create-role --role-name "$ROLE" --tags "$TAG" --assume-role-policy-document '{
    "Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
fi
aws iam attach-role-policy --role-name "$ROLE" --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
aws iam put-role-policy --role-name "$ROLE" --policy-name tracebar-app --policy-document "{
  \"Version\":\"2012-10-17\",\"Statement\":[
   {\"Effect\":\"Allow\",\"Action\":\"ssm:GetParameter\",\"Resource\":\"arn:aws:ssm:${AWS_REGION}:${ACCOUNT}:parameter${PARAM}\"},
   {\"Effect\":\"Allow\",\"Action\":\"kms:Decrypt\",\"Resource\":\"*\",\"Condition\":{\"StringEquals\":{\"kms:ViaService\":\"ssm.${AWS_REGION}.amazonaws.com\"}}},
   {\"Effect\":\"Allow\",\"Action\":\"s3:GetObject\",\"Resource\":\"arn:aws:s3:::${BUCKET}/releases/*\"}]}"
if ! aws iam get-instance-profile --instance-profile-name "$PROFILE" >/dev/null 2>&1; then
  aws iam create-instance-profile --instance-profile-name "$PROFILE" --tags "$TAG" >/dev/null
  aws iam add-role-to-instance-profile --instance-profile-name "$PROFILE" --role-name "$ROLE"
  log "waiting for instance profile to propagate"
  sleep 12
fi

# ---- Security group: 8080 from CloudFront origin-facing prefix list only ----
VPC=$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)
SG=$(aws ec2 describe-security-groups --filters Name=group-name,Values="$SG_NAME" Name=vpc-id,Values="$VPC" --query 'SecurityGroups[0].GroupId' --output text)
if [ "$SG" = "None" ] || [ -z "$SG" ]; then
  SG=$(aws ec2 create-security-group --group-name "$SG_NAME" --description "Tracebar origin: CloudFront only" --vpc-id "$VPC" \
    --tag-specifications "ResourceType=security-group,Tags=[{$TAG}]" --query GroupId --output text)
  PL=$(aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing --query 'PrefixLists[0].PrefixListId' --output text)
  aws ec2 authorize-security-group-ingress --group-id "$SG" --ip-permissions \
    "IpProtocol=tcp,FromPort=8080,ToPort=8080,PrefixListIds=[{PrefixListId=$PL,Description=CloudFront}]" >/dev/null
  log "created security group $SG (8080 from $PL)"
fi
save sg "$SG"

# ---- EC2 instance ----
IID=$(aws ec2 describe-instances --filters Name=tag:Project,Values=tracebar Name=instance-state-name,Values=pending,running,stopping,stopped \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)
if [ "$IID" = "None" ] || [ -z "$IID" ]; then
  AMI=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 --query Parameter.Value --output text)
  UD=$(mktemp)
  python3 - "$UD" <<'PY'
import sys
ud = open('deploy/userdata.sh').read().replace('__UNIT__', open('deploy/tracebar.service').read().rstrip('\n'))
open(sys.argv[1], 'w').write(ud)
PY
  log "launching t4g.micro from $AMI"
  IID=$(aws ec2 run-instances --image-id "$AMI" --instance-type t4g.micro \
    --iam-instance-profile Name="$PROFILE" --security-group-ids "$SG" \
    --block-device-mappings 'DeviceName=/dev/xvda,Ebs={VolumeSize=8,VolumeType=gp3,Encrypted=true,DeleteOnTermination=true}' \
    --metadata-options HttpTokens=required,HttpEndpoint=enabled \
    --user-data "file://$UD" \
    --tag-specifications "ResourceType=instance,Tags=[{$TAG},{Key=Name,Value=tracebar}]" "ResourceType=volume,Tags=[{$TAG}]" \
    --query 'Instances[0].InstanceId' --output text)
  rm -f "$UD"
fi
save instance "$IID"
aws ec2 wait instance-running --instance-ids "$IID"
DNS=$(aws ec2 describe-instances --instance-ids "$IID" --query 'Reservations[0].Instances[0].PublicDnsName' --output text)
save origin "$DNS"
log "instance $IID at $DNS"

# ---- CloudFront ----
DIST=$(aws cloudfront list-distributions --query "DistributionList.Items[?Comment=='tracebar'].Id | [0]" --output text)
if [ "$DIST" = "None" ] || [ -z "$DIST" ]; then
  CFG=$(mktemp)
  cat > "$CFG" <<JSON
{
  "DistributionConfig": {
    "CallerReference": "tracebar-$(date +%s)",
    "Comment": "tracebar",
    "Enabled": true,
    "PriceClass": "PriceClass_100",
    "HttpVersion": "http2and3",
    "IsIPV6Enabled": true,
    "Origins": { "Quantity": 1, "Items": [{
      "Id": "ec2-origin",
      "DomainName": "$DNS",
      "CustomOriginConfig": {
        "HTTPPort": 8080, "HTTPSPort": 443,
        "OriginProtocolPolicy": "http-only",
        "OriginReadTimeout": 60, "OriginKeepaliveTimeout": 60,
        "OriginSslProtocols": { "Quantity": 1, "Items": ["TLSv1.2"] }
      }
    }]},
    "DefaultCacheBehavior": {
      "TargetOriginId": "ec2-origin",
      "ViewerProtocolPolicy": "redirect-to-https",
      "Compress": true,
      "AllowedMethods": { "Quantity": 7, "Items": ["GET","HEAD","OPTIONS","PUT","POST","PATCH","DELETE"],
        "CachedMethods": { "Quantity": 2, "Items": ["GET","HEAD"] } },
      "CachePolicyId": "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
      "OriginRequestPolicyId": "b689b0a8-53d0-40ab-baf2-68738e2966ac"
    }
  },
  "Tags": { "Items": [{ "Key": "Project", "Value": "tracebar" }] }
}
JSON
  DIST=$(aws cloudfront create-distribution-with-tags --distribution-config-with-tags "file://$CFG" --query Distribution.Id --output text)
  rm -f "$CFG"
  log "created CloudFront distribution $DIST"
else
  # Keep the origin pointing at the current instance DNS (changes after stop/start).
  CUR=$(aws cloudfront get-distribution-config --id "$DIST" --query 'DistributionConfig.Origins.Items[0].DomainName' --output text)
  if [ "$CUR" != "$DNS" ]; then
    log "updating CloudFront origin $CUR -> $DNS"
    TMP=$(mktemp)
    aws cloudfront get-distribution-config --id "$DIST" > "$TMP"
    ETAG=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['ETag'])" "$TMP")
    python3 - "$TMP" "$DNS" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))['DistributionConfig']
d['Origins']['Items'][0]['DomainName'] = sys.argv[2]
json.dump(d, open(sys.argv[1], 'w'))
PY
    aws cloudfront update-distribution --id "$DIST" --if-match "$ETAG" --distribution-config "file://$TMP" >/dev/null
    rm -f "$TMP"
  fi
fi
save distribution "$DIST"
DOMAIN=$(aws cloudfront get-distribution --id "$DIST" --query Distribution.DomainName --output text)
save domain "$DOMAIN"
log "done. URL: https://$DOMAIN  (distribution status: $(aws cloudfront get-distribution --id "$DIST" --query Distribution.Status --output text))"
