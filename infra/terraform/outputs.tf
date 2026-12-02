output "service_url" {
  description = "HTTPS URL of the application (App Runner managed endpoint)."
  value       = "https://${aws_apprunner_service.app.service_url}"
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
  description = "ARN of the RDS-managed Secrets Manager secret holding the master credentials (the secret value is not exposed)."
  value       = aws_db_instance.main.master_user_secret[0].secret_arn
}

output "app_instance_role_arn" {
  description = "ARN of the IAM role assumed by the running application."
  value       = aws_iam_role.app_instance.arn
}

output "vpc_id" {
  description = "ID of the VPC containing the database and the App Runner VPC connector."
  value       = aws_vpc.main.id
}

output "app_db_secret_arn" {
  description = "ARN of the application database credentials secret (value written by the role provisioning job)."
  value       = aws_secretsmanager_secret.app.arn
}

output "migration_db_secret_arn" {
  description = "ARN of the migration database credentials secret (value written by the role provisioning job)."
  value       = aws_secretsmanager_secret.migration.arn
}

output "ecr_repository_url" {
  description = "URL of the private ECR repository."
  value       = aws_ecr_repository.app.repository_url
}

output "jobs_cluster_name" {
  description = "Name of the ECS cluster for one-off jobs."
  value       = aws_ecs_cluster.jobs.name
}

output "migration_task_definition_arn" {
  description = "ARN of the migration ECS task definition."
  value       = aws_ecs_task_definition.migration.arn
}

output "provision_roles_task_definition_arn" {
  description = "ARN of the role provisioning ECS task definition."
  value       = aws_ecs_task_definition.provision_roles.arn
}

output "private_subnet_ids" {
  description = "IDs of the private subnets."
  value       = aws_subnet.private[*].id
}

output "jobs_security_group_id" {
  description = "ID of the security group for one-off ECS jobs."
  value       = aws_security_group.jobs.id
}
