# ECS on Fargate: one long-running web service and one one-off migration task
# definition (run once per release by the deploy workflow, before the web
# service is updated). Demo seeding is never run here.

resource "aws_cloudwatch_log_group" "web" {
  name              = "/ecs/${local.name}/web"
  retention_in_days = var.log_retention_days
}

resource "aws_cloudwatch_log_group" "migrate" {
  name              = "/ecs/${local.name}/migrate"
  retention_in_days = var.log_retention_days
}

resource "aws_ecs_cluster" "this" {
  name = local.name

  setting {
    name  = "containerInsights"
    value = var.container_insights ? "enabled" : "disabled"
  }
}

locals {
  image = "${aws_ecr_repository.web.repository_url}:${var.image_tag}"

  # The app reads a single DATABASE_URL, but the RDS-managed master secret is
  # JSON {username,password}. ECS injects the two keys as DB_USER/DB_PASSWORD
  # and this shell prelude URL-encodes them into DATABASE_URL at start-up, so
  # no password is ever stored in the task definition or Terraform state.
  database_url_prelude = <<-EOT
    export DATABASE_URL="$(node -e 'const e=encodeURIComponent,v=process.env;process.stdout.write("postgres://"+e(v.DB_USER)+":"+e(v.DB_PASSWORD)+"@"+v.DB_HOST+":"+v.DB_PORT+"/"+v.DB_NAME+(v.DB_URL_PARAMS?"?"+v.DB_URL_PARAMS:""))')"
  EOT

  app_environment = concat(
    [
      { name = "NODE_ENV", value = "production" },
      { name = "AWS_REGION", value = local.region },
      { name = "DB_HOST", value = aws_db_instance.this.address },
      { name = "DB_PORT", value = tostring(aws_db_instance.this.port) },
      { name = "DB_NAME", value = var.db_name },
      { name = "DB_URL_PARAMS", value = var.database_url_params },
      { name = "DB_POOL_MAX", value = tostring(var.db_pool_max) },
      { name = "BETTER_AUTH_URL", value = local.app_url },
      { name = "FILE_STORAGE_DIR", value = var.file_storage_dir },
      { name = "S3_BUCKET_EVIDENCE", value = aws_s3_bucket.evidence.bucket },
      { name = "MAX_UPLOAD_MB", value = tostring(var.max_upload_mb) },
      { name = "COGNITO_ISSUER", value = "https://cognito-idp.${local.region}.amazonaws.com/${aws_cognito_user_pool.this.id}" },
      { name = "COGNITO_USER_POOL_ID", value = aws_cognito_user_pool.this.id },
      { name = "COGNITO_CLIENT_ID", value = aws_cognito_user_pool_client.web.id },
      { name = "COGNITO_DOMAIN", value = "https://${aws_cognito_user_pool_domain.this.domain}.auth.${local.region}.amazoncognito.com" },
    ],
    var.node_extra_ca_certs != "" ? [{ name = "NODE_EXTRA_CA_CERTS", value = var.node_extra_ca_certs }] : []
  )

  db_secrets = [
    { name = "DB_USER", valueFrom = "${aws_db_instance.this.master_user_secret[0].secret_arn}:username::" },
    { name = "DB_PASSWORD", valueFrom = "${aws_db_instance.this.master_user_secret[0].secret_arn}:password::" },
  ]

  app_secrets = concat(local.db_secrets, [
    { name = "BETTER_AUTH_SECRET", valueFrom = aws_secretsmanager_secret.auth.arn },
    { name = "COGNITO_CLIENT_SECRET", valueFrom = aws_secretsmanager_secret.cognito_client.arn },
    { name = "APP_SECRETS_KEY", valueFrom = aws_secretsmanager_secret.app_secrets_key.arn },
  ])
}

resource "aws_ecs_task_definition" "web" {
  family                   = "${local.name}-web"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.web_cpu
  memory                   = var.web_memory
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.task.arn
  skip_destroy             = true # keep old revisions for rollback

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([
    {
      name         = "web"
      image        = local.image
      essential    = true
      entryPoint   = ["sh", "-c"]
      command      = ["${trimspace(local.database_url_prelude)} && exec npm start"]
      portMappings = [{ containerPort = 3000, protocol = "tcp" }]
      environment  = local.app_environment
      secrets      = local.app_secrets
      linuxParameters = {
        initProcessEnabled = true
      }
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.web.name
          awslogs-region        = local.region
          awslogs-stream-prefix = "web"
        }
      }
    }
  ])
}

resource "aws_ecs_task_definition" "migrate" {
  family                   = "${local.name}-migrate"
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
      name       = "migrate"
      image      = local.image
      essential  = true
      entryPoint = ["sh", "-c"]
      # Migrations only. Demo seeding (db:seed-demo) must never run outside local development.
      command     = ["${trimspace(local.database_url_prelude)} && exec npm run db:migrate"]
      environment = local.app_environment
      secrets     = local.db_secrets
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.migrate.name
          awslogs-region        = local.region
          awslogs-stream-prefix = "migrate"
        }
      }
    }
  ])
}

resource "aws_ecs_service" "web" {
  name                              = "${local.name}-web"
  cluster                           = aws_ecs_cluster.this.id
  task_definition                   = aws_ecs_task_definition.web.arn
  desired_count                     = var.web_desired_count
  launch_type                       = "FARGATE"
  platform_version                  = "LATEST"
  health_check_grace_period_seconds = 60
  enable_ecs_managed_tags           = true
  propagate_tags                    = "SERVICE"
  enable_execute_command            = false

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.web.arn
    container_name   = "web"
    container_port   = 3000
  }

  depends_on = [aws_lb_listener.https]

  lifecycle {
    # Releases are rolled out by .github/workflows/deploy.yml, which registers a
    # new task definition revision (same family) with the new image.
    ignore_changes = [task_definition]
  }
}
