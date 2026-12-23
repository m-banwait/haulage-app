# ---------------------------------------------------------------------------
# General
# ---------------------------------------------------------------------------
variable "project" {
  description = "Short project name used in resource names."
  type        = string
  default     = "haulage"
}

variable "environment" {
  description = "Deployment environment."
  type        = string
  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment must be \"staging\" or \"production\"."
  }
}

variable "app_domain_name" {
  description = "Public host name of the app (e.g. app.example.ca). Point a DNS CNAME/alias at the ALB after apply."
  type        = string
}

variable "certificate_arn" {
  description = "ARN of an ISSUED ACM certificate for app_domain_name, in the same region as the ALB."
  type        = string
}

# ---------------------------------------------------------------------------
# Network
# ---------------------------------------------------------------------------
variable "vpc_cidr" {
  description = "CIDR block for the VPC (two /24 public and two /24 private subnets are carved from it)."
  type        = string
  default     = "10.40.0.0/16"
}

variable "single_nat_gateway" {
  description = "true = one NAT gateway shared by both AZs (cheaper, staging). false = one NAT gateway per AZ (production)."
  type        = bool
  default     = true
}

# ---------------------------------------------------------------------------
# Load balancer
# ---------------------------------------------------------------------------
variable "alb_deletion_protection" {
  description = "Protect the ALB from accidental deletion."
  type        = bool
  default     = true
}

variable "alb_ssl_policy" {
  description = "TLS policy for the HTTPS listener."
  type        = string
  default     = "ELBSecurityPolicy-TLS13-1-2-2021-06"
}

variable "health_check_path" {
  description = "ALB target health check path. The app has no dedicated health route yet, so '/' with 2xx/3xx is used."
  type        = string
  default     = "/"
}

variable "health_check_matcher" {
  description = "HTTP codes treated as healthy."
  type        = string
  default     = "200-399"
}

# ---------------------------------------------------------------------------
# Containers (ECS Fargate)
# ---------------------------------------------------------------------------
variable "image_tag" {
  description = "Image tag used when Terraform (re)registers the task definitions. Day-to-day releases are done by the deploy workflow, which registers new revisions with the commit SHA."
  type        = string
  default     = "bootstrap"
}

variable "cpu_architecture" {
  description = "Fargate CPU architecture. Must match the image (GitHub-hosted ubuntu runners build X86_64)."
  type        = string
  default     = "X86_64"
  validation {
    condition     = contains(["X86_64", "ARM64"], var.cpu_architecture)
    error_message = "cpu_architecture must be X86_64 or ARM64."
  }
}

variable "web_cpu" {
  description = "Fargate CPU units for one web task (1024 = 1 vCPU)."
  type        = number
  default     = 512
}

variable "web_memory" {
  description = "Fargate memory (MiB) for one web task."
  type        = number
  default     = 1024
}

variable "web_desired_count" {
  description = "Number of web tasks."
  type        = number
  default     = 1
}

variable "migrate_cpu" {
  description = "Fargate CPU units for the one-off migration task."
  type        = number
  default     = 256
}

variable "migrate_memory" {
  description = "Fargate memory (MiB) for the one-off migration task."
  type        = number
  default     = 512
}

variable "container_insights" {
  description = "Enable CloudWatch Container Insights on the ECS cluster (extra CloudWatch metric charges)."
  type        = bool
  default     = false
}

variable "log_retention_days" {
  description = "CloudWatch Logs retention for app, migration and RDS log groups."
  type        = number
  default     = 30
}

variable "db_pool_max" {
  description = "DB_POOL_MAX per web task. Keep (web tasks x db_pool_max) + migration + admin well below the RDS max_connections for the instance class."
  type        = number
  default     = 10
}

variable "max_upload_mb" {
  description = "MAX_UPLOAD_MB passed to the app."
  type        = number
  default     = 15
}

variable "file_storage_dir" {
  description = "FILE_STORAGE_DIR passed to the app. On Fargate this is EPHEMERAL task storage until the S3 storage adapter is implemented."
  type        = string
  default     = "/data/files"
}

variable "database_url_params" {
  description = "Query string appended to the DATABASE_URL built at container start. verify-full requires the image to trust the Amazon RDS CA bundle (see infra/README.md)."
  type        = string
  default     = "sslmode=verify-full"
}

variable "node_extra_ca_certs" {
  description = "Path inside the image of the Amazon RDS CA bundle, exported as NODE_EXTRA_CA_CERTS. Empty = not set."
  type        = string
  default     = "/app/certs/rds-global-bundle.pem"
}

# ---------------------------------------------------------------------------
# Database (RDS PostgreSQL)
# ---------------------------------------------------------------------------
variable "db_engine_version" {
  description = "RDS PostgreSQL engine version. Confirm the exact minor is offered in the region: aws rds describe-db-engine-versions --engine postgres --region ca-central-1."
  type        = string
  default     = "18.7"
}

variable "db_instance_class" {
  description = "RDS instance class."
  type        = string
  default     = "db.t4g.micro"
}

variable "db_allocated_storage" {
  description = "Initial gp3 storage in GiB."
  type        = number
  default     = 20
}

variable "db_max_allocated_storage" {
  description = "Storage autoscaling ceiling in GiB."
  type        = number
  default     = 100
}

variable "db_multi_az" {
  description = "Run a synchronous standby in a second AZ."
  type        = bool
  default     = false
}

variable "db_backup_retention_days" {
  description = "RDS automated backup (point-in-time restore) retention in days."
  type        = number
  default     = 14
}

variable "db_performance_insights_enabled" {
  description = "Enable RDS Performance Insights (7-day free retention tier)."
  type        = bool
  default     = false
}

variable "db_name" {
  description = "Initial database name."
  type        = string
  default     = "haulage"
}

variable "db_master_username" {
  description = "Master user name. The password is generated and stored by RDS in Secrets Manager (manage_master_user_password)."
  type        = string
  default     = "haulage_admin"
}

variable "db_connections_alarm_threshold" {
  description = "Alarm when DatabaseConnections exceeds this value. Set to roughly 80% of max_connections for the instance class."
  type        = number
  default     = 60
}

variable "db_cpu_alarm_threshold" {
  description = "Alarm when RDS CPUUtilization (%) stays above this value."
  type        = number
  default     = 80
}

variable "db_free_storage_alarm_bytes" {
  description = "Alarm when RDS FreeStorageSpace drops below this many bytes."
  type        = number
  default     = 2147483648 # 2 GiB
}

# ---------------------------------------------------------------------------
# Evidence storage (S3)
# ---------------------------------------------------------------------------
variable "evidence_bucket_name" {
  description = "Name of the private evidence/PDF bucket. Empty = <project>-<environment>-evidence-<account id>."
  type        = string
  default     = ""
}

# ---------------------------------------------------------------------------
# Sign-in (Cognito)
# ---------------------------------------------------------------------------
variable "cognito_domain_prefix" {
  description = "Prefix for the Cognito hosted sign-in domain. Empty = <project>-<environment>-<account id>."
  type        = string
  default     = ""
}

variable "cognito_callback_paths" {
  description = "OAuth callback paths on app_domain_name. Must match the app's OIDC provider configuration."
  type        = list(string)
  default     = ["/api/auth/callback/cognito"]
}

variable "cognito_user_pool_tier" {
  description = "Cognito feature plan: LITE, ESSENTIALS or PLUS."
  type        = string
  default     = "ESSENTIALS"
}

# ---------------------------------------------------------------------------
# Secrets
# ---------------------------------------------------------------------------
variable "secret_recovery_window_days" {
  description = "Days a deleted secret can be restored (0 = delete immediately)."
  type        = number
  default     = 30
}

# ---------------------------------------------------------------------------
# Alerts
# ---------------------------------------------------------------------------
variable "alarm_email" {
  description = "Optional e-mail subscribed to the alarm SNS topic (the recipient must confirm). Empty = no subscription."
  type        = string
  default     = ""
}

variable "alb_5xx_alarm_threshold" {
  description = "Alarm when ALB or target 5xx responses in 5 minutes exceed this count."
  type        = number
  default     = 5
}

# ---------------------------------------------------------------------------
# Backups (AWS Backup)
# ---------------------------------------------------------------------------
variable "backup_daily_retention_days" {
  description = "Retention of daily AWS Backup snapshots of the database."
  type        = number
  default     = 35
}

variable "backup_monthly_retention_days" {
  description = "Retention of monthly AWS Backup snapshots of the database."
  type        = number
  default     = 365
}

variable "backup_copy_enabled" {
  description = "Copy daily backups to a vault in the aws.backup_copy provider region (default ca-west-1 in the env configs)."
  type        = bool
  default     = false
}

variable "backup_copy_retention_days" {
  description = "Retention of cross-region backup copies."
  type        = number
  default     = 35
}

# ---------------------------------------------------------------------------
# CI/CD (GitHub Actions OIDC) - optional
# ---------------------------------------------------------------------------
variable "github_repository" {
  description = "owner/repo allowed to deploy via GitHub OIDC. Empty = no deploy role is created."
  type        = string
  default     = ""
}

variable "create_github_oidc_provider" {
  description = "Create the account-wide GitHub OIDC identity provider. Set true in exactly one environment per AWS account; the other environment looks it up."
  type        = bool
  default     = false
}

# ---------------------------------------------------------------------------
# Monitoring (C02, v1.0)
# ---------------------------------------------------------------------------
variable "ops_check_enabled" {
  description = "Run the hourly app check (database, migrations, unresolved financial exceptions) and alarm when it stops."
  type        = bool
  default     = true
}

# --- v1.1 scan worker ------------------------------------------------------------
variable "worker_cpu" {
  description = "Fargate CPU units for one scan worker task (1024 = 1 vCPU). It prepares page images, so it needs a little more than idle."
  type        = number
  default     = 512
}

variable "worker_memory" {
  description = "Fargate memory (MiB) for one scan worker task."
  type        = number
  default     = 1024
}

variable "worker_desired_count" {
  description = "Number of scan worker tasks. 0 until AI reading is approved; then 1 is enough (jobs are claimed safely if there are more). Each company reads with its own API key, entered in Settings -> Scanning. With 0, scans are still split by hand."
  type        = number
  default     = 0
}

variable "scan_effort" {
  description = "How hard Claude works on each reading: low, medium or high."
  type        = string
  default     = "medium"

  validation {
    condition     = contains(["low", "medium", "high"], var.scan_effort)
    error_message = "scan_effort must be low, medium or high."
  }
}
