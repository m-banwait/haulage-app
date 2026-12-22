# v1.1 · Scan worker: one long-running Fargate task that reads scanned tickets.
#
# - The queue is the scan_job table in PostgreSQL (no SQS): the worker claims
#   jobs with SELECT ... FOR UPDATE SKIP LOCKED, so more than one task is safe.
# - It is the only task that receives ANTHROPIC_API_KEY. The key is injected by
#   its own execution role; the web service's roles cannot read it.
# - It has no load balancer and listens on no port. It reaches the Anthropic
#   API over HTTPS through the NAT gateway (security group rule tasks_https).
# - Liveness: the worker writes a heartbeat row every poll; Settings -> Scanning
#   and `npm run ops:check` report it as stopped when it is older than 2 minutes.

# The key's secret container is created WITHOUT a value, so the key never enters
# Terraform state. An operator sets it once after apply (see infra/README.md).
# ECS cannot start a task whose secret has no value, so worker_desired_count
# stays 0 until then. Scans are still stored and split by hand.
#
# Files: the worker reads uploaded scans and writes each ticket's PDF. Web and
# worker tasks do not share a disk, so this needs the S3 file storage listed
# under "Open items" in infra/README.md before AI reading is used in AWS.
resource "aws_secretsmanager_secret" "anthropic" {
  name                    = "${local.name}/anthropic-api-key"
  description             = "ANTHROPIC_API_KEY for the ${var.environment} scan worker only. Value set manually (see infra/README.md)."
  recovery_window_in_days = var.secret_recovery_window_days
}

resource "aws_cloudwatch_log_group" "worker" {
  name              = "/ecs/${local.name}/worker"
  retention_in_days = var.log_retention_days
}

# --- Worker execution role: image, logs, and the worker's own secrets only ----
resource "aws_iam_role" "worker_execution" {
  name               = "${local.name}-ecs-worker-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "worker_execution_managed" {
  role       = aws_iam_role.worker_execution.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "worker_execution_secrets" {
  statement {
    sid     = "InjectWorkerSecrets"
    actions = ["secretsmanager:GetSecretValue"]
    resources = [
      aws_db_instance.this.master_user_secret[0].secret_arn,
      aws_secretsmanager_secret.anthropic.arn,
    ]
  }
}

resource "aws_iam_role_policy" "worker_execution_secrets" {
  name   = "inject-worker-secrets"
  role   = aws_iam_role.worker_execution.id
  policy = data.aws_iam_policy_document.worker_execution_secrets.json
}

locals {
  worker_environment = concat(local.app_environment, [
    { name = "SCAN_EFFORT", value = var.scan_effort },
    { name = "SCAN_POLL_MS", value = "3000" },
  ])

  worker_secrets = concat(local.db_secrets, [
    { name = "ANTHROPIC_API_KEY", valueFrom = aws_secretsmanager_secret.anthropic.arn },
  ])
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "${local.name}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.worker_cpu
  memory                   = var.worker_memory
  execution_role_arn       = aws_iam_role.worker_execution.arn
  # Same application role as the web tasks: evidence bucket read/write, nothing else.
  task_role_arn = aws_iam_role.task.arn
  skip_destroy  = true # keep old revisions for rollback

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([
    {
      name        = "worker"
      image       = local.image
      essential   = true
      entryPoint  = ["sh", "-c"]
      command     = ["${trimspace(local.database_url_prelude)} && exec npm run worker"]
      environment = local.worker_environment
      secrets     = local.worker_secrets
      linuxParameters = {
        initProcessEnabled = true
      }
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.worker.name
          awslogs-region        = local.region
          awslogs-stream-prefix = "worker"
        }
      }
    }
  ])
}

resource "aws_ecs_service" "worker" {
  name                    = "${local.name}-worker"
  cluster                 = aws_ecs_cluster.this.id
  task_definition         = aws_ecs_task_definition.worker.arn
  desired_count           = var.worker_desired_count
  launch_type             = "FARGATE"
  platform_version        = "LATEST"
  enable_ecs_managed_tags = true
  propagate_tags          = "SERVICE"
  enable_execute_command  = false

  # A job claimed by a stopped task returns to the queue after 30 minutes, so a
  # brief overlap or gap during a deploy loses nothing.
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = false
  }

  lifecycle {
    # Releases register a new revision with the new image (deploy workflow).
    ignore_changes = [task_definition]
  }
}
