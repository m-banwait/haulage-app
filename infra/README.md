# AWS infrastructure (C01 plan, C02 monitoring, C03 scan worker)

> **NOT APPLIED — nothing has been created in AWS.**
> This folder is a reviewed-on-paper plan. It has only been checked offline with
> `terraform validate`. No AWS account, credentials or paid resources were used.
> Do not apply it without explicit authorization (and, for production, pilot acceptance — WORKPLAN.md C02).

Region: **AWS Canada Central (`ca-central-1`)**. Every resource is tagged
`Project=haulage`, `Environment=<env>`, `ManagedBy=terraform`, `DataResidency=Canada`.
The region variables refuse anything outside `ca-*`.

```
infra/terraform/
  modules/app_stack/   the whole stack, used by both environments
  envs/staging/        small and cheap
  envs/production/     Multi-AZ, 2 tasks, NAT per AZ
```

## What each environment creates

| Part                    | Staging                                                | Production                                    |
| ----------------------- | ------------------------------------------------------ | --------------------------------------------- |
| Network                 | VPC, 2 AZs, public + private subnets, **1 NAT gateway** | Same, **1 NAT gateway per AZ**                 |
| Entry point             | ALB, HTTPS 443 (your ACM certificate), HTTP 80 → 301 to HTTPS | Same, ALB deletion protection on       |
| Web app                 | ECS Fargate service, **1 task**, 0.5 vCPU / 1 GB        | **2 tasks**, 0.5 vCPU / 1 GB each             |
| Migrations              | Separate one-off task definition (`npm run db:migrate`) | Same                                          |
| Scan worker (v1.1)      | ECS Fargate service, **0 tasks** until AI reading is approved, then 1 task, 0.5 vCPU / 1 GB; no load balancer; reaches the Anthropic API over HTTPS through the NAT gateway, with each company's own API key | Same |
| Images                  | ECR repository, immutable tags, scan on push            | Same                                          |
| Database                | RDS PostgreSQL 18, **db.t4g.micro**, single AZ, encrypted, private, deletion protection | **db.t4g.small Multi-AZ**, Performance Insights |
| Files (evidence, PDFs)  | Private S3 bucket, versioned, SSE-S3, TLS-only, **no expiry rules** (tax records ≥ 6 years) | Same |
| Sign-in                 | Cognito user pool + OIDC app client, admin-created users only | Same                                    |
| Secrets                 | Secrets Manager: RDS-managed DB password, `BETTER_AUTH_SECRET`, Cognito client secret, `APP_SECRETS_KEY` (encrypts companies' API keys) | Same |
| Access                  | Separate ECS execution role and task role (S3 evidence bucket + own secrets only); the worker has its own execution role, which reads only the database password and `APP_SECRETS_KEY` | Same     |
| Alerts                  | CloudWatch alarms (ALB 5xx, unhealthy targets, RDS CPU / free storage / connections) → SNS | Same + Container Insights |
| App check (v1.0)        | Hourly `npm run ops:check` task (EventBridge Scheduler); alarms when it stops, finds a problem, or financial exceptions stay open a day; AWS Backup job failures → SNS | Same |
| Backups                 | RDS PITR 14 days; AWS Backup vault in ca-central-1: daily 14 d, monthly 90 d | daily 35 d, monthly 7 years |
| Cross-region copy       | Off (variable; goes to **ca-west-1** if enabled)        | Off (same)                                    |
| CI deploy role          | Optional GitHub OIDC role (only if `github_repository` is set) | Same                                   |

v1.1 adds the scan worker. It reads tickets with Claude through Anthropic's API instead of Textract, and uses
a PostgreSQL table as its queue instead of SQS (see ASSUMPTIONS.md, "Scanning (v1.1)"). There is no Anthropic key
in AWS: each company's administrator enters the company's own key in Settings → Scanning, and it is stored
encrypted with `APP_SECRETS_KEY`.

Monitoring, restore, rollback and the monthly cost assumptions are in [RUNBOOK.md](RUNBOOK.md).
After a deploy, the Deploy workflow runs the app check; the Rollback workflow
(`.github/workflows/rollback.yml`) points the service back at an earlier image without touching the
database.

## Validate offline (Windows PowerShell, Docker Desktop)

```powershell
cd C:\Users\<you>\Documents\haulage-app\infra\terraform
docker run --rm -v "${PWD}:/work" -w /work hashicorp/terraform:latest fmt -check -recursive
docker run --rm -v "${PWD}:/work" -w /work/envs/staging hashicorp/terraform:latest init -backend=false
docker run --rm -v "${PWD}:/work" -w /work/envs/staging hashicorp/terraform:latest validate
docker run --rm -v "${PWD}:/work" -w /work/envs/production hashicorp/terraform:latest init -backend=false
docker run --rm -v "${PWD}:/work" -w /work/envs/production hashicorp/terraform:latest validate
```

Each `validate` should print `Success! The configuration is valid.` Afterwards you can delete the
`envs\*\.terraform` folders (they are ignored by git). CI runs the same checks (`.github/workflows/ci.yml`).

## Later: steps to actually deploy (human, with authorization)

Do staging first. Commands are for AWS CloudShell (bash, in the AWS console, in `ca-central-1`).

1. **Check the region.** Confirm PostgreSQL 18.7 is offered:
   `aws rds describe-db-engine-versions --engine postgres --engine-version 18.7 --region ca-central-1`.
   If not, set `db_engine_version` to an available 18.x minor.
2. **Certificate.** Request an ACM certificate for the app host name in `ca-central-1` (DNS validation).
3. **State bucket.** Create it and enable the S3 backend — instructions are in `envs/<env>/backend.tf`. Run `terraform init`.
4. **Variables.** Copy `terraform.tfvars.example` to `terraform.tfvars` and fill it in (no secrets go in it).
5. **Plan and review.** `terraform plan -var web_desired_count=0 -out=tfplan`. A second person reviews the plan.
   Only then `terraform apply tfplan`. The web service is created with 0 tasks.
6. **Set the auth secret and the app secrets key once** (the values never enter Terraform state). Web tasks
   cannot start without both. Never change the app secrets key afterwards: companies' stored API keys would
   become unreadable, and each administrator would have to enter theirs again.
   `aws secretsmanager put-secret-value --secret-id haulage-staging/better-auth-secret --secret-string "$(openssl rand -base64 48)"`
   `aws secretsmanager put-secret-value --secret-id haulage-staging/app-secrets-key --secret-string "$(openssl rand -base64 32)"`
7. **Point DNS** for the host name at the `alb_dns_name` output.
   **Scan worker (v1.1), only once AI reading is approved:** raise the worker to 1 task (`worker_desired_count = 1`
   in `terraform.tfvars`, plan, review, apply). Each company's administrator then enters the company's own
   Anthropic API key in Settings → Scanning.
8. **Push the image to ECR** (tag `bootstrap`, matching `image_tag`):
   `aws ecr get-login-password | docker login --username AWS --password-stdin <ecr_repository_url host>`, then
   `docker build -t <ecr_repository_url>:bootstrap .` and `docker push <ecr_repository_url>:bootstrap`.
9. **Run the migration task once:**
   `aws ecs run-task --cluster haulage-staging --launch-type FARGATE --task-definition haulage-staging-migrate --network-configuration "awsvpcConfiguration={subnets=[<private_subnet_ids>],securityGroups=[<tasks_security_group_id>],assignPublicIp=DISABLED}"`
   and check it exits 0 (logs: `/ecs/haulage-staging/migrate`). Demo seeding is never run in AWS.
10. **Deploy the service:** `terraform plan -out=tfplan` (now with the default task count), review, `terraform apply tfplan`.
11. **Users:** create office users in the Cognito console (self sign-up is disabled).
12. **Later releases:** GitHub → Actions → _Deploy_ (`.github/workflows/deploy.yml`). It builds and pushes the image
    (tag = commit SHA), runs the migration task once, and only if it succeeds updates the service. Set the GitHub
    variable `AWS_DEPLOY_ROLE_ARN` per environment (Terraform output `deploy_role_arn`) and add required reviewers to
    the `production` environment.

## Open items before real use (not verified)

- **File storage:** the app writes attachments to `FILE_STORAGE_DIR`, which on Fargate is temporary task disk.
  The S3 adapter (`S3_BUCKET_EVIDENCE` is already passed) must exist before real records are stored.
- **Scan worker files:** the worker reads uploaded scans and writes each ticket's PDF. Web and worker tasks do not
  share a disk, so the S3 adapter above is also needed before the worker runs in AWS.
- **Database TLS:** `DATABASE_URL` is built at container start from the RDS secret with `sslmode=verify-full`.
  The image must include the Amazon RDS CA bundle at `/app/certs/rds-global-bundle.pem` (`NODE_EXTRA_CA_CERTS`).
- **Password rotation:** RDS rotates the managed master password (default every 7 days); running tasks keep the
  old value. Before C02, use a least-privilege app database role or restart tasks after rotation.
- **Health check:** the ALB checks `/` (2xx/3xx). Add a dedicated `/api/health` route.
- **Cognito callback** path (`/api/auth/callback/cognito`) must match the app's OIDC setup when it is added.
- Instance class support for PostgreSQL 18, AWS Backup copy to `ca-west-1`, and all prices below are unverified.

## Monthly cost estimate (unverified)

> **Unverified estimate in USD, ca-central-1 on-demand prices recalled from memory, before tax, low traffic.**
> Check every line with the [AWS Pricing Calculator](https://calculator.aws/) before any approval.

| Item                       | Staging | Production | Assumption                                                                 |
| -------------------------- | ------: | ---------: | -------------------------------------------------------------------------- |
| NAT gateway(s)             |    ~$37 |       ~$73 | ~$0.05/h each, 730 h; 1 vs 2 gateways; little data processed              |
| Public IPv4 addresses      |    ~$11 |       ~$15 | $0.005/h each: ALB 2 + NAT 1 (staging) / ALB 2 + NAT 2 (production)         |
| Application Load Balancer  |    ~$22 |       ~$25 | ~$0.025/h + under 1 LCU average                                            |
| ECS Fargate (web)          |    ~$20 |       ~$40 | 0.5 vCPU + 1 GB ≈ $0.027/h per task, 730 h; 1 vs 2 tasks                   |
| ECS Fargate (scan worker)  |  $0–20 |     $0–20 | Same size, 1 task when AI reading is on; $0 while it is 0 tasks             |
| RDS instance               |    ~$13 |       ~$53 | db.t4g.micro single-AZ ≈ $0.018/h; db.t4g.small Multi-AZ ≈ $0.072/h        |
| RDS storage (gp3)          |     ~$3 |       ~$13 | ~$0.127/GB-month; 20 GB single-AZ vs 50 GB doubled for Multi-AZ           |
| AWS Backup snapshots       |   ~$1–3 |      ~$3–8 | ~$0.095/GB-month, a few GB of real data, incremental; grows with 7-year monthly copies |
| Secrets Manager            |     ~$2 |        ~$2 | 4 secrets × $0.40                                                          |
| CloudWatch (logs, alarms, Container Insights) | ~$3 | ~$10 | 1–3 GB logs/month, 6 alarms; Container Insights in production only |
| ECR, S3, SNS, Cognito      |     ~$2 |        ~$4 | Few GB of images and files; Cognito free tier (< 10,000 monthly users)     |
| **Total (rough)**          | **~$116** | **~$246** | Scan worker at 0 tasks. Excludes Route 53 (~$0.50/zone), data transfer beyond free tier, Extended Support, taxes |

Claude API usage for reading scans is billed by Anthropic to the account that owns each company's API key, not
by AWS, and is not in this table. Settings → Scanning sets a monthly limit, and Reports → Scanning shows the
estimated cost.

Biggest staging lever: the NAT gateway and public IPv4 addresses (~40% of staging). Staging can be scaled to 0 tasks
and the database stopped (up to 7 days at a time) when unused; the NAT gateway and ALB still bill.

## Azure equivalents (migration guide only — not in scope)

From WORKPLAN.md section 8. Only the AWS deployment is in scope now.

| Purpose                         | AWS (this plan)                         | Azure equivalent                                   |
| ------------------------------- | --------------------------------------- | -------------------------------------------------- |
| Container registry and runtime  | Amazon ECR, ECS on Fargate              | Azure Container Registry, Container Apps           |
| HTTPS entry point               | Application Load Balancer, ACM          | Container Apps HTTPS ingress and certificate       |
| Database                        | Amazon RDS for PostgreSQL               | Azure Database for PostgreSQL Flexible Server      |
| Ticket photos, PDFs and exports | Private Amazon S3                       | Private Azure Blob Storage                         |
| v1.1 scan processing            | Amazon SQS with dead-letter queue       | Azure Service Bus queue with dead-letter handling  |
| v1.1 workslip extraction        | Amazon Textract + field mapping         | Azure Document Intelligence + field mapping        |
| User sign-in                    | Amazon Cognito via OpenID Connect       | Microsoft Entra External ID via OpenID Connect     |
| Workload access and secrets     | IAM task roles, Secrets Manager         | Managed identities, Key Vault                      |
| Logs, metrics and alerts        | Amazon CloudWatch                       | Azure Monitor, Application Insights                |
