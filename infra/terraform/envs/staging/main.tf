# STAGING - NOT APPLIED. Nothing has been created in AWS.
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
  environment = "staging"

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

  # Network: one shared NAT gateway to save cost.
  vpc_cidr           = "10.40.0.0/16"
  single_nat_gateway = true

  # Staging may be torn down; production keeps deletion protection on the ALB.
  alb_deletion_protection = false

  # Web: 1 task (var.web_desired_count), 0.5 vCPU / 1 GB.
  web_desired_count = var.web_desired_count

  # v1.1 scan worker: 0 tasks until the Anthropic key is set (infra/README.md).
  worker_desired_count = var.worker_desired_count
  web_cpu              = 512
  web_memory           = 1024
  container_insights   = false
  log_retention_days   = 30

  # Database: smallest Graviton burstable class, single AZ.
  # db.t4g.micro max_connections is ~100: 1 task x 10 + rolling deploy + migration stays well below.
  db_engine_version               = var.db_engine_version
  db_instance_class               = "db.t4g.micro"
  db_allocated_storage            = 20
  db_max_allocated_storage        = 50
  db_multi_az                     = false
  db_backup_retention_days        = 14
  db_performance_insights_enabled = false
  db_pool_max                     = 10
  db_connections_alarm_threshold  = 60

  backup_daily_retention_days   = 14
  backup_monthly_retention_days = 90
  backup_copy_enabled           = var.backup_copy_enabled

  secret_recovery_window_days = 7
  alarm_email                 = var.alarm_email

  github_repository           = var.github_repository
  create_github_oidc_provider = var.create_github_oidc_provider
}
