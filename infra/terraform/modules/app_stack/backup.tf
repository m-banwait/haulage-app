# AWS Backup for the database, in addition to RDS automated backups
# (point-in-time restore, db_backup_retention_days).
#
# The primary vault is in the stack's region (ca-central-1 by default).
# Cross-region copy is OFF by default; when enabled the copy goes to the
# aws.backup_copy provider region (ca-west-1 by default in the env configs),
# so backups stay in Canada either way.

resource "aws_backup_vault" "main" {
  name = "${local.name}-vault"
}

resource "aws_backup_vault" "copy" {
  count    = var.backup_copy_enabled ? 1 : 0
  provider = aws.backup_copy

  name = "${local.name}-vault-copy"
}

resource "aws_backup_plan" "db" {
  name = "${local.name}-db"

  # Daily at 08:00 UTC, after the RDS backup window (06:00-07:00 UTC).
  rule {
    rule_name         = "daily"
    target_vault_name = aws_backup_vault.main.name
    schedule          = "cron(0 8 * * ? *)"
    start_window      = 60
    completion_window = 360

    lifecycle {
      delete_after = var.backup_daily_retention_days
    }

    recovery_point_tags = {
      BackupRule = "daily"
    }

    dynamic "copy_action" {
      for_each = var.backup_copy_enabled ? [1] : []
      content {
        destination_vault_arn = aws_backup_vault.copy[0].arn
        lifecycle {
          delete_after = var.backup_copy_retention_days
        }
      }
    }
  }

  # Monthly on the 1st at 09:00 UTC.
  rule {
    rule_name         = "monthly"
    target_vault_name = aws_backup_vault.main.name
    schedule          = "cron(0 9 1 * ? *)"
    start_window      = 60
    completion_window = 360

    lifecycle {
      delete_after = var.backup_monthly_retention_days
    }

    recovery_point_tags = {
      BackupRule = "monthly"
    }
  }
}

data "aws_iam_policy_document" "backup_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["backup.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "backup" {
  name               = "${local.name}-backup"
  assume_role_policy = data.aws_iam_policy_document.backup_assume.json
}

resource "aws_iam_role_policy_attachment" "backup" {
  role       = aws_iam_role.backup.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup"
}

resource "aws_iam_role_policy_attachment" "backup_restore" {
  role       = aws_iam_role.backup.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForRestores"
}

resource "aws_backup_selection" "db" {
  name         = "${local.name}-db"
  plan_id      = aws_backup_plan.db.id
  iam_role_arn = aws_iam_role.backup.arn
  resources    = [aws_db_instance.this.arn]
}
