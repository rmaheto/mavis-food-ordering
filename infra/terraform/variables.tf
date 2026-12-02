variable "aws_region" {
  description = "AWS region for all resources. eu-west-2 (London) is a proposal pending review."
  type        = string
  default     = "eu-west-2"
}

variable "project_name" {
  description = "Name prefix for resources."
  type        = string
  default     = "mavis-food-ordering"
}

variable "environment" {
  description = "Deployment environment name, for example production or staging."
  type        = string
  default     = "production"
}

variable "app_image_identifier" {
  description = "Full container image reference including tag, already available in ECR or ECR Public."
  type        = string
}

variable "app_image_repository_type" {
  description = "Registry type of the application image: ECR (private) or ECR_PUBLIC."
  type        = string
  default     = "ECR"

  validation {
    condition     = contains(["ECR", "ECR_PUBLIC"], var.app_image_repository_type)
    error_message = "app_image_repository_type must be ECR or ECR_PUBLIC."
  }
}

variable "app_port" {
  description = "Port the application container listens on."
  type        = number
  default     = 8080
}

variable "app_cpu" {
  description = "App Runner instance CPU units (for example 1024 = 1 vCPU)."
  type        = string
  default     = "1024"
}

variable "app_memory" {
  description = "App Runner instance memory in MB."
  type        = string
  default     = "2048"
}

variable "app_min_instances" {
  description = "Minimum number of provisioned application instances."
  type        = number
  default     = 1
}

variable "app_max_instances" {
  description = "Maximum number of application instances."
  type        = number
  default     = 2
}

variable "health_check_path" {
  description = "HTTP path used for the service health check."
  type        = string
  default     = "/ready"
}

variable "app_environment" {
  description = "Additional non-secret environment variables for the application. Do not put secrets here."
  type        = map(string)
  default     = {}
}

variable "app_secret_arns" {
  description = "Map of environment variable name to the ARN of an existing Secrets Manager secret (plain secret ARN, no JSON key suffix). Values are injected at runtime."
  type        = map(string)
  default     = {}
}

variable "vpc_cidr" {
  description = "CIDR block of the VPC."
  type        = string
  default     = "10.20.0.0/16"
}

variable "db_name" {
  description = "Name of the initial application database."
  type        = string
  default     = "mavis"
}

variable "db_username" {
  description = "Master username for the database. The password is generated and managed by RDS in Secrets Manager."
  type        = string
  default     = "mavis_admin"
}

variable "db_engine_version" {
  description = "PostgreSQL engine version (major version, or full version)."
  type        = string
  default     = "16"
}

variable "db_instance_class" {
  description = "RDS instance class."
  type        = string
  default     = "db.t4g.micro"
}

variable "db_allocated_storage" {
  description = "Allocated database storage in GiB."
  type        = number
  default     = 20
}

variable "db_backup_retention_days" {
  description = "Days to keep automated backups. Must be at least 1 to keep automated backups enabled."
  type        = number
  default     = 7

  validation {
    condition     = var.db_backup_retention_days >= 1 && var.db_backup_retention_days <= 35
    error_message = "db_backup_retention_days must be between 1 and 35 so automated backups stay enabled."
  }
}

variable "db_multi_az" {
  description = "Run the database in multiple availability zones. Availability needs are unspecified; confirm before deployment."
  type        = bool
  default     = false
}

variable "db_deletion_protection" {
  description = "Protect the database against accidental deletion."
  type        = bool
  default     = true
}

variable "db_skip_final_snapshot" {
  description = "Skip the final snapshot when the database is destroyed."
  type        = bool
  default     = false
}

variable "db_ca_file" {
  description = "Path of the CA bundle inside the container, used to verify the database server certificate."
  type        = string
  default     = "/etc/ssl/rds/global-bundle.pem"
}

variable "db_parameter_group_family" {
  description = "Parameter group family of the PostgreSQL engine version."
  type        = string
  default     = "postgres16"
}

variable "db_ca_cert_identifier" {
  description = "Identifier of the CA certificate used by the database instance."
  type        = string
  default     = "rds-ca-rsa2048-g1"
}

variable "app_db_role" {
  description = "Name of the least-privilege database role used by the application."
  type        = string
  default     = "mavis_app"
}

variable "migration_db_role" {
  description = "Name of the database role used to run migrations."
  type        = string
  default     = "mavis_migrator"
}
