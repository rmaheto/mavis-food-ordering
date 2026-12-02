locals {
  job_common_environment = {
    DB_HOST    = aws_db_instance.main.address
    DB_PORT    = tostring(aws_db_instance.main.port)
    DB_NAME    = var.db_name
    DB_CA_FILE = var.db_ca_file
    APP_REGION = var.aws_region
  }

  migration_environment = merge(local.job_common_environment, {
    MIGRATION_DB_SECRET_ARN = aws_secretsmanager_secret.migration.arn
  })

  provision_environment = merge(local.job_common_environment, {
    MASTER_DB_SECRET_ARN    = local.master_db_secret_arn
    DB_SECRET_ARN           = aws_secretsmanager_secret.app.arn
    MIGRATION_DB_SECRET_ARN = aws_secretsmanager_secret.migration.arn
    APP_DB_ROLE             = var.app_db_role
    MIGRATION_DB_ROLE       = var.migration_db_role
  })
}

# ---------------------------------------------------------------------------
# Image repository
# ---------------------------------------------------------------------------

resource "aws_ecr_repository" "app" {
  name                 = local.name
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}

# ---------------------------------------------------------------------------
# One-off jobs on ECS Fargate, started by an operator (no service, no schedule)
# ---------------------------------------------------------------------------

resource "aws_ecs_cluster" "jobs" {
  name = "${local.name}-jobs"
}

resource "aws_cloudwatch_log_group" "jobs" {
  name              = "${local.name}-jobs"
  retention_in_days = 30
}

resource "aws_security_group" "jobs" {
  name_prefix = "${local.name}-jobs-"
  description = "One-off ECS jobs"
  vpc_id      = aws_vpc.main.id

  egress {
    description = "HTTPS to the private interface endpoints"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = [var.vpc_cidr]
  }

  egress {
    description = "PostgreSQL inside the VPC"
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = [var.vpc_cidr]
  }

  egress {
    description     = "HTTPS to S3 through the gateway endpoint for image layers"
    from_port       = 443
    to_port         = 443
    protocol        = "tcp"
    prefix_list_ids = [aws_vpc_endpoint.s3.prefix_list_id]
  }

  lifecycle {
    create_before_destroy = true
  }
}

data "aws_iam_policy_document" "ecs_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

# Execution role: pull from the repository and write to the log group only.
resource "aws_iam_role" "job_execution" {
  name               = "${local.name}-job-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

data "aws_iam_policy_document" "job_execution" {
  statement {
    sid       = "EcrAuthorizationToken"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid       = "PullFromRepository"
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
    resources = [aws_ecr_repository.app.arn]
  }

  statement {
    sid       = "WriteJobLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.jobs.arn}:*"]
  }
}

resource "aws_iam_role_policy" "job_execution" {
  name   = "${local.name}-job-execution"
  role   = aws_iam_role.job_execution.id
  policy = data.aws_iam_policy_document.job_execution.json
}

# Separate roles for the containers themselves; their policies are in secrets.tf.
resource "aws_iam_role" "migration_job" {
  name               = "${local.name}-migration-job"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_iam_role" "provision_job" {
  name               = "${local.name}-provision-job"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_ecs_task_definition" "migration" {
  family                   = "${local.name}-migration"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "512"
  execution_role_arn       = aws_iam_role.job_execution.arn
  task_role_arn            = aws_iam_role.migration_job.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([
    {
      name      = "migration"
      image     = var.app_image_identifier
      essential = true
      command   = ["node", "src/migration.ts"]

      environment = [for k, v in local.migration_environment : { name = k, value = v }]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.jobs.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "migration"
        }
      }
    }
  ])
}

resource "aws_ecs_task_definition" "provision_roles" {
  family                   = "${local.name}-provision-roles"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "512"
  execution_role_arn       = aws_iam_role.job_execution.arn
  task_role_arn            = aws_iam_role.provision_job.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([
    {
      name      = "provision-roles"
      image     = var.app_image_identifier
      essential = true
      command   = ["node", "src/provision-roles.ts"]

      environment = [for k, v in local.provision_environment : { name = k, value = v }]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.jobs.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "provision-roles"
        }
      }
    }
  ])
}
