output "service_url" {
  description = "HTTPS URL of the application, or null when App Runner is disabled."
  value       = var.enable_app_runner ? "https://${aws_apprunner_service.app[0].service_url}" : null
}

output "image_delivery_url" {
  description = "HTTPS base URL for cached image delivery (CloudFront)."
  value       = "https://${aws_cloudfront_distribution.images.domain_name}"
}

output "image_bucket_name" {
  description = "Name of the private S3 image bucket."
  value       = aws_s3_bucket.images.id
}

output "database_endpoint" {
  description = "Private hostname of the PostgreSQL database."
  value       = aws_db_instance.main.address
}

output "database_port" {
  description = "Port of the PostgreSQL database."
  value       = aws_db_instance.main.port
}

output "database_name" {
  description = "Name of the application database."
  value       = var.db_name
}

output "database_secret_arn" {
  description = "ARN of the RDS managed secret holding the master credential."
  value       = aws_db_instance.main.master_user_secret[0].secret_arn
}

output "app_instance_role_arn" {
  description = "ARN of the IAM role assumed by the running application."
  value       = aws_iam_role.app_instance.arn
}

output "vpc_id" {
  description = "ID of the VPC containing the database and private endpoints."
  value       = aws_vpc.main.id
}

output "app_database_secret_arn" {
  description = "ARN of the application database secret."
  value       = aws_secretsmanager_secret.app.arn
}

output "migration_database_secret_arn" {
  description = "ARN of the migration database secret."
  value       = aws_secretsmanager_secret.migration.arn
}

output "task_repository_url" {
  description = "URL of the private repository for one-off task images."
  value       = aws_ecr_repository.tasks.repository_url
}

output "task_cluster_name" {
  description = "Name of the Fargate cluster for deliberate runs."
  value       = aws_ecs_cluster.tasks.name
}

output "migration_task_definition_arn" {
  description = "ARN of the migration task definition."
  value       = aws_ecs_task_definition.migration.arn
}

output "role_provisioning_task_definition_arn" {
  description = "ARN of the role provisioning task definition."
  value       = aws_ecs_task_definition.provision_roles.arn
}

output "private_subnet_ids" {
  description = "Identifiers of the private subnets."
  value       = aws_subnet.private[*].id
}

output "task_security_group_id" {
  description = "Identifier of the one-off execution security group."
  value       = aws_security_group.task.id
}
