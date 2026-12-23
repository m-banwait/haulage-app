output "alb_dns_name" {
  description = "Point the app_domain_name DNS record (CNAME or alias) here."
  value       = aws_lb.web.dns_name
}

output "ecr_repository_url" {
  description = "Push web images here (tag = git commit SHA)."
  value       = aws_ecr_repository.web.repository_url
}

output "ecs_cluster_name" {
  value = aws_ecs_cluster.this.name
}

output "ecs_service_name" {
  value = aws_ecs_service.web.name
}

output "web_task_family" {
  value = aws_ecs_task_definition.web.family
}

output "migrate_task_family" {
  value = aws_ecs_task_definition.migrate.family
}

output "ops_task_family" {
  description = "The hourly app check (npm run ops:check). Run it by hand after a deploy or restore."
  value       = aws_ecs_task_definition.ops.family
}

output "private_subnet_ids" {
  value = aws_subnet.private[*].id
}

output "tasks_security_group_id" {
  value = aws_security_group.tasks.id
}

output "db_endpoint" {
  value = aws_db_instance.this.endpoint
}

output "db_master_secret_arn" {
  description = "Secrets Manager secret (managed by RDS) holding the master username/password."
  value       = aws_db_instance.this.master_user_secret[0].secret_arn
}

output "auth_secret_arn" {
  description = "Set its value once after the first apply (see infra/README.md)."
  value       = aws_secretsmanager_secret.auth.arn
}

output "app_secrets_key_arn" {
  description = "v1.1: encrypts companies' API keys (web app and scan worker). Set its value once after the first apply and never change it (see infra/README.md)."
  value       = aws_secretsmanager_secret.app_secrets_key.arn
}

output "worker_service_name" {
  value = aws_ecs_service.worker.name
}

output "evidence_bucket_name" {
  value = aws_s3_bucket.evidence.bucket
}

output "cognito_user_pool_id" {
  value = aws_cognito_user_pool.this.id
}

output "cognito_client_id" {
  value = aws_cognito_user_pool_client.web.id
}

output "cognito_issuer" {
  value = "https://cognito-idp.${local.region}.amazonaws.com/${aws_cognito_user_pool.this.id}"
}

output "alarm_topic_arn" {
  value = aws_sns_topic.alarms.arn
}

output "backup_vault_name" {
  value = aws_backup_vault.main.name
}

output "deploy_role_arn" {
  description = "Set as the GitHub variable AWS_DEPLOY_ROLE_ARN (environment-scoped). Null when github_repository is empty."
  value       = local.create_deploy_role ? aws_iam_role.deploy[0].arn : null
}
