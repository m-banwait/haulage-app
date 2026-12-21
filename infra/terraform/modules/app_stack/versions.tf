# NOT APPLIED. This module has only been validated offline (terraform validate).
terraform {
  required_version = ">= 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
      # aws             = primary region (ca-central-1 by default)
      # aws.backup_copy = destination region for the optional cross-region backup copy
      configuration_aliases = [aws.backup_copy]
    }
  }
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}
data "aws_partition" "current" {}

locals {
  name       = "${var.project}-${var.environment}"
  account_id = data.aws_caller_identity.current.account_id
  region     = data.aws_region.current.region
  partition  = data.aws_partition.current.partition

  app_url              = "https://${var.app_domain_name}"
  evidence_bucket_name = var.evidence_bucket_name != "" ? var.evidence_bucket_name : "${local.name}-evidence-${local.account_id}"
  cognito_domain       = var.cognito_domain_prefix != "" ? var.cognito_domain_prefix : "${local.name}-${local.account_id}"
  db_major_version     = split(".", var.db_engine_version)[0]
}
