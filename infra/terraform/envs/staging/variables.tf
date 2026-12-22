variable "aws_region" {
  description = "Primary region. Canada Central by default; must be a Canadian region."
  type        = string
  default     = "ca-central-1"
  validation {
    condition     = startswith(var.aws_region, "ca-")
    error_message = "Data residency: aws_region must be a Canadian region (ca-*)."
  }
}

variable "backup_copy_region" {
  description = "Region for optional cross-region backup copies (only used when backup_copy_enabled = true)."
  type        = string
  default     = "ca-west-1"
  validation {
    condition     = startswith(var.backup_copy_region, "ca-")
    error_message = "Data residency: backup_copy_region must be a Canadian region (ca-*)."
  }
}

variable "aws_account_id" {
  description = "Optional guard: Terraform refuses to run against any other AWS account."
  type        = string
  default     = ""
}

variable "app_domain_name" {
  description = "Public host name for staging, e.g. staging.haulage.example.ca."
  type        = string
}

variable "certificate_arn" {
  description = "ACM certificate ARN (ca-central-1) covering app_domain_name."
  type        = string
}

variable "image_tag" {
  description = "Image tag for the initial task definitions (the deploy workflow handles later releases)."
  type        = string
  default     = "bootstrap"
}

variable "db_engine_version" {
  description = "RDS PostgreSQL version. Confirm availability in ca-central-1 before applying."
  type        = string
  default     = "18.7"
}

variable "backup_copy_enabled" {
  description = "Copy daily database backups to backup_copy_region."
  type        = bool
  default     = false
}

variable "alarm_email" {
  description = "Optional e-mail address for alarm notifications."
  type        = string
  default     = ""
}

variable "github_repository" {
  description = "owner/repo allowed to deploy via GitHub OIDC. Empty = no deploy role."
  type        = string
  default     = ""
}

variable "create_github_oidc_provider" {
  description = "Create the account-wide GitHub OIDC provider here (true in only one env per AWS account)."
  type        = bool
  default     = true
}

variable "worker_desired_count" {
  description = "Scan worker tasks (v1.1). Keep 0 until AI reading is approved and the anthropic-api-key secret has a value: ECS cannot start a task whose secret is empty. Scans can still be split by hand."
  type        = number
  default     = 0
}

variable "web_desired_count" {
  description = "Number of web tasks. Use 0 for the very first apply (before the image is pushed and migrations have run)."
  type        = number
  default     = 1
}
