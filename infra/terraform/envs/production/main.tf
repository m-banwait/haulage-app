# PRODUCTION - NOT APPLIED. Nothing has been created in AWS.
# Do not apply without explicit authorization and pilot acceptance (WORKPLAN.md C02).
# Validate offline:  terraform init -backend=false && terraform validate

terraform {
  required_version = ">= 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

locals {
  environment = "production"

  tags = {
    Project       = "haulage"
    Environment   = local.environment
    ManagedBy     = "terraform"
    DataResidency = "Canada"
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = var.aws_account_id != "" ? [var.aws_account_id] : null

  default_tags {
    tags = local.tags
  }
}

# Destination region for optional cross-region backup copies (Canada West).
provider "aws" {
  alias               = "backup_copy"
  region              = var.backup_copy_region
  allowed_account_ids = var.aws_account_id != "" ? [var.aws_account_id] : null

  default_tags {
    tags = local.tags
  }
}

module "app" {
  source = "../../modules/app_stack"

  providers = {
    aws             = aws
    aws.backup_copy = aws.backup_copy
  }

  environment     = local.environment
  app_domain_name = var.app_domain_name
  certificate_arn = var.certificate_arn
  image_tag       = var.image_tag

  # Network: one NAT gateway per AZ so an AZ outage does not cut egress.
  vpc_cidr           = "10.50.0.0/16"
  single_nat_gateway = false

  alb_deletion_protection = true

  # Web: 2 tasks (var.web_desired_count, one per AZ), 0.5 vCPU / 1 GB each.
  web_desired_count = var.web_desired_count

  # v1.1 scan worker: 0 tasks until the Anthropic key is set (infra/README.md).
  worker_desired_count = var.worker_desired_count
  web_cpu              = 512
  web_memory           = 1024
  container_insights   = true
  log_retention_days   = 365

  # Database: Multi-AZ standby. db.t4g.small max_connections is ~200:
  # 2 tasks x 10 (x2 during a rolling deploy) + migration + admin stays well below.
  db_engine_version               = var.db_engine_version
  db_instance_class               = "db.t4g.small"
  db_allocated_storage            = 50
  db_max_allocated_storage        = 200
  db_multi_az                     = true
  db_backup_retention_days        = 14
  db_performance_insights_enabled = true
  db_pool_max                     = 10
  db_connections_alarm_threshold  = 150

  # Daily snapshots for 35 days, monthly snapshots for 7 years (tax records >= 6 years).
  backup_daily_retention_days   = 35
  backup_monthly_retention_days = 2557
  backup_copy_enabled           = var.backup_copy_enabled

  secret_recovery_window_days = 30
  alarm_email                 = var.alarm_email

  github_repository           = var.github_repository
  create_github_oidc_provider = var.create_github_oidc_provider
}
