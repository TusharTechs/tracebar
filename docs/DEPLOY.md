# Deployment (AWS)

Production: **https://d361wosi1w89vj.cloudfront.net** (WebSocket: `wss://d361wosi1w89vj.cloudfront.net/ws`)

## Architecture

```
browser ──HTTPS / WSS──▶ CloudFront (d361wosi1w89vj.cloudfront.net, PriceClass_100, HTTP/2+3)
                              │  HTTP :8080, caching disabled, all viewer headers except Host
                              ▼
                      EC2 t4g.micro, Amazon Linux 2023 arm64, Node 22
                      systemd: tracebar.service (Restart=always), user `tracebar`
                      node /opt/tracebar/dist/server.cjs   (static + /api + /ws + /healthz)
                              │ outbound only
                              ▼
                      Twelve Data REST + WebSocket (API key server-side only)
```

Why this setup:
- **CloudFront** gives a valid HTTPS certificate and WebSocket upgrade forwarding on the `*.cloudfront.net` domain. It needs no custom domain, no ACM certificate and no load balancer.
- **One small EC2 instance** keeps a long-lived WebSocket connection to Twelve Data. The Basic plan allows one connection per key, which the server shares across every browser. Serverless options would need a separate connection store and still could not hold the upstream socket.
- **No SSH.** Administration goes through SSM Session Manager and Run Command. The security group accepts TCP 8080 only from the CloudFront origin-facing managed prefix list (`pl-82a045eb`), so the origin is not reachable directly.

## Resources (all tagged `Project=tracebar`, region us-west-2)

| Resource | Id |
|---|---|
| EC2 instance | `<instance-id>` (t4g.micro, gp3 8 GB, encrypted, IMDSv2 required) |
| Security group | `<security-group-id>` (8080 from `pl-82a045eb` only) |
| IAM role / instance profile | `tracebar-ec2` (SSM core + GetParameter on one parameter + s3:GetObject on `releases/*`) |
| SSM SecureString | `/tracebar/TWELVEDATA_API_KEY` |
| S3 bucket (private, SSE-S3) | `tracebar-deploy-<account-id>-us-west-2` |
| CloudFront distribution | `<distribution-id>` → `d361wosi1w89vj.cloudfront.net` |

The real ids are saved in `deploy/.state/`, which is gitignored. They are replaced with placeholders here.

## Cost estimate

| Item | Monthly cost |
|---|---|
| t4g.micro on demand | ≈ USD 6.1 |
| 8 GB gp3 | ≈ USD 0.64 |
| Public IPv4 address | ≈ USD 3.6 |
| CloudFront, S3, SSM (standard parameters) | within the free tier at demo traffic |

**Total: about USD 10 per month.** Run `deploy/teardown.sh` after judging to bring it to zero.

## Commands

```bash
deploy/provision.sh                 # one-time (idempotent): bucket, secret, role, SG, EC2, CloudFront
deploy/deploy.sh                    # npm run build -> upload -> SSM run: swap release, refresh env, restart, health check
DIST_DIR=/path/to/dist deploy/deploy.sh   # deploy a prebuilt dist/ snapshot
deploy/teardown.sh                  # delete everything (waits for CloudFront disable, ~5-15 min)
```

To update the API key, edit `.env` and re-run `deploy/provision.sh`, which overwrites the SSM parameter. Then run `deploy/deploy.sh`, which rewrites `/etc/tracebar.env` and restarts the service.

## Logs and operations

```bash
aws ssm start-session --target <instance-id> --region us-west-2
sudo journalctl -u tracebar -f
sudo systemctl status tracebar
curl -s https://d361wosi1w89vj.cloudfront.net/healthz
```

Releases are extracted to `/opt/tracebar/releases/<UTC time>-<git sha>/dist`. `/opt/tracebar/dist` is a symlink that `deploy.sh` swaps atomically. To roll back, point the symlink at an older release and restart the service.

## Security notes

- The API key never reaches the repository, the frontend bundle, EC2 user data or command output. It lives in SSM as a SecureString. At deploy time it is written to `/etc/tracebar.env`, which is root-owned with mode 600. systemd reads that file through `EnvironmentFile`.
- The service runs as an unprivileged user with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp` and `MemoryMax=400M`.
- The instance role can read only that one parameter and the release objects.
- CloudFront redirects HTTP to HTTPS and does not cache anything, so `/api` responses are never shared between users. Caching static assets is a possible later step.

## Known caveats

- If the instance is **stopped and started**, its public DNS name changes. Re-run `deploy/provision.sh`, which detects the change and updates the CloudFront origin (this takes a few minutes to propagate). A reboot keeps the DNS name.
- The Twelve Data Basic plan allows **one WebSocket connection per key**. While production is streaming, a local `npm run dev` with the same key will fight it for that connection. Stop one of them, or use a separate key locally.
- CloudFront closes idle WebSocket connections after about 10 minutes without traffic. The server should send a ping every 30 seconds or less, and the client should reconnect.
