# C02 monitoring (v1.0). NOT APPLIED.
#
# An hourly one-off task runs `npm run ops:check` with the web image. It checks the database,
# migrations and unresolved financial exceptions, and prints one JSON line of numbers (no business
# data). Log metric filters turn that line into metrics, and alarms go to the same SNS topic as the
# others:
#   - ops check missing for 2 hours (the check itself stopped running)
#   - ops check found a problem
#   - financial exceptions left unresolved for a whole day
# AWS Backup job failures are sent to the topic by an EventBridge rule. No queue or worker.

resource "aws_cloudwatch_log_group" "ops" {
  name              = "/ecs/${local.name}/ops"
  retention_in_days = var.log_retention_days
}

resource "aws_ecs_task_definition" "ops" {
  family                   = "${local.name}-ops"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.migrate_cpu
  memory                   = var.migrate_memory
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.task.arn
  skip_destroy             = true

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([
    {
      name       = "ops"
      image      = local.image
      essential  = true
      entryPoint = ["sh", "-c"]
      # Reads only. Exit code 1 means a problem; the JSON line feeds the metric filters below.
      command     = ["${trimspace(local.database_url_prelude)} && exec npm run ops:check"]
      environment = concat(local.app_environment, [{ name = "OPS_BACKUP_SOURCE", value = "aws" }])
      secrets     = local.db_secrets
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.ops.name
          awslogs-region        = local.region
          awslogs-stream-prefix = "ops"
        }
      }
    }
  ])
}

# --- Hourly schedule (EventBridge Scheduler -> ECS RunTask) --------------------
locals {
  # Without a revision: the deploy workflow registers a new revision with each release image.
  ops_task_family_arn = "arn:${local.partition}:ecs:${local.region}:${local.account_id}:task-definition/${aws_ecs_task_definition.ops.family}"
}

data "aws_iam_policy_document" "scheduler_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_iam_role" "ops_scheduler" {
  name               = "${local.name}-ops-scheduler"
  assume_role_policy = data.aws_iam_policy_document.scheduler_assume.json
}

data "aws_iam_policy_document" "ops_scheduler" {
  statement {
    sid       = "RunOpsTask"
    actions   = ["ecs:RunTask"]
    resources = [local.ops_task_family_arn, "${local.ops_task_family_arn}:*"]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.this.arn]
    }
  }

  statement {
    sid       = "PassTaskRoles"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.task_execution.arn, aws_iam_role.task.arn]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "ops_scheduler" {
  name   = "run-ops-check"
  role   = aws_iam_role.ops_scheduler.id
  policy = data.aws_iam_policy_document.ops_scheduler.json
}

resource "aws_scheduler_schedule" "ops_check" {
  name                         = "${local.name}-ops-check"
  description                  = "Hourly app check: database, migrations, unresolved financial exceptions."
  schedule_expression          = "rate(1 hour)"
  schedule_expression_timezone = "America/Toronto"
  state                        = var.ops_check_enabled ? "ENABLED" : "DISABLED"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_ecs_cluster.this.arn
    role_arn = aws_iam_role.ops_scheduler.arn

    ecs_parameters {
      task_definition_arn = local.ops_task_family_arn
      launch_type         = "FARGATE"
      task_count          = 1

      network_configuration {
        subnets          = aws_subnet.private[*].id
        security_groups  = [aws_security_group.tasks.id]
        assign_public_ip = false
      }
    }

    retry_policy {
      maximum_retry_attempts       = 2
      maximum_event_age_in_seconds = 1800
    }
  }
}

# --- Metrics from the ops check's JSON line ---------------------------------
locals {
  ops_namespace = "Haulage/${local.name}"
}

resource "aws_cloudwatch_log_metric_filter" "ops_runs" {
  name           = "${local.name}-ops-check-runs"
  log_group_name = aws_cloudwatch_log_group.ops.name
  pattern        = "{ $.ops_check_run = 1 }"

  metric_transformation {
    name      = "OpsCheckRuns"
    namespace = local.ops_namespace
    value     = "1"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_log_metric_filter" "ops_problems" {
  name           = "${local.name}-ops-check-problems"
  log_group_name = aws_cloudwatch_log_group.ops.name
  pattern        = "{ $.ops_check_run = 1 && $.problems > 0 }"

  metric_transformation {
    name      = "OpsCheckProblems"
    namespace = local.ops_namespace
    value     = "$.problems"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_log_metric_filter" "financial_exceptions" {
  name           = "${local.name}-financial-exceptions"
  log_group_name = aws_cloudwatch_log_group.ops.name
  pattern        = "{ $.ops_check_run = 1 && $.financial_exceptions >= 0 }"

  metric_transformation {
    name      = "UnresolvedFinancialExceptions"
    namespace = local.ops_namespace
    value     = "$.financial_exceptions"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "ops_check_missing" {
  alarm_name          = "${local.name}-ops-check-missing"
  alarm_description   = "The hourly app check has not run for 2 hours."
  namespace           = local.ops_namespace
  metric_name         = "OpsCheckRuns"
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
  actions_enabled     = var.ops_check_enabled
}

resource "aws_cloudwatch_metric_alarm" "ops_check_problems" {
  alarm_name          = "${local.name}-ops-check-problems"
  alarm_description   = "The hourly app check found a problem (database, migrations). See the /ecs/${local.name}/ops log."
  namespace           = local.ops_namespace
  metric_name         = "OpsCheckProblems"
  statistic           = "Maximum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "financial_exceptions" {
  alarm_name          = "${local.name}-financial-exceptions"
  alarm_description   = "Payable exceptions, unclassified receipts or GST/HST flags have stayed open for a whole day. Open the app's Overview."
  namespace           = local.ops_namespace
  metric_name         = "UnresolvedFinancialExceptions"
  statistic           = "Minimum"
  period              = 3600
  evaluation_periods  = 24
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# --- AWS Backup job failures -> SNS -------------------------------------------
resource "aws_cloudwatch_event_rule" "backup_failed" {
  name        = "${local.name}-backup-failed"
  description = "An AWS Backup job for this environment failed, aborted or expired."
  event_pattern = jsonencode({
    source        = ["aws.backup"]
    "detail-type" = ["Backup Job State Change", "Copy Job State Change"]
    detail = {
      state           = ["FAILED", "ABORTED", "EXPIRED"]
      backupVaultName = [aws_backup_vault.main.name]
    }
  })
}

resource "aws_cloudwatch_event_target" "backup_failed" {
  rule      = aws_cloudwatch_event_rule.backup_failed.name
  target_id = "alarms-topic"
  arn       = aws_sns_topic.alarms.arn
}

# The topic policy keeps the account's own access and lets CloudWatch alarms and EventBridge
# (this account only) publish.
data "aws_iam_policy_document" "alarms_topic" {
  statement {
    sid       = "AccountOwner"
    actions   = ["sns:Publish", "sns:Subscribe", "sns:GetTopicAttributes", "sns:SetTopicAttributes", "sns:ListSubscriptionsByTopic"]
    resources = [aws_sns_topic.alarms.arn]

    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${local.account_id}:root"]
    }
  }

  statement {
    sid       = "AwsServicesPublish"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alarms.arn]

    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com", "events.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "alarms" {
  arn    = aws_sns_topic.alarms.arn
  policy = data.aws_iam_policy_document.alarms_topic.json
}
