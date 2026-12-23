# Two separate ECS roles:
#   task_execution -> used by the ECS agent: pull the image, write logs, and
#                     inject the task's secrets at start-up.
#   task           -> used by the application code: evidence bucket objects
#                     and its own secrets, nothing else.

locals {
  app_secret_arns = [
    aws_db_instance.this.master_user_secret[0].secret_arn,
    aws_secretsmanager_secret.auth.arn,
    aws_secretsmanager_secret.cognito_client.arn,
    aws_secretsmanager_secret.app_secrets_key.arn,
  ]
}

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

# --- Task execution role -----------------------------------------------------
resource "aws_iam_role" "task_execution" {
  name               = "${local.name}-ecs-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "task_execution_managed" {
  role       = aws_iam_role.task_execution.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "task_execution_secrets" {
  statement {
    sid       = "InjectOwnSecrets"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = local.app_secret_arns
  }
}

resource "aws_iam_role_policy" "task_execution_secrets" {
  name   = "inject-own-secrets"
  role   = aws_iam_role.task_execution.id
  policy = data.aws_iam_policy_document.task_execution_secrets.json
}

# --- Task (application) role ---------------------------------------------------
resource "aws_iam_role" "task" {
  name               = "${local.name}-ecs-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

data "aws_iam_policy_document" "task" {
  statement {
    sid       = "ListEvidenceBucket"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.evidence.arn]
  }

  # Read/write only. No s3:DeleteObject: evidence is a tax record (>= 6 years).
  statement {
    sid = "ReadWriteEvidenceObjects"
    actions = [
      "s3:GetObject",
      "s3:GetObjectVersion",
      "s3:PutObject",
      "s3:AbortMultipartUpload",
    ]
    resources = ["${aws_s3_bucket.evidence.arn}/*"]
  }

  statement {
    sid       = "ReadOwnSecrets"
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = local.app_secret_arns
  }
}

resource "aws_iam_role_policy" "task" {
  name   = "app-access"
  role   = aws_iam_role.task.id
  policy = data.aws_iam_policy_document.task.json
}
