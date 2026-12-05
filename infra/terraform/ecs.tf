resource "aws_ecr_repository" "tasks" {
  name                 = "${local.name}-tasks"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_cloudwatch_log_group" "tasks" {
  name              = "/${local.name}/one-off"
  retention_in_days = 30
}

resource "aws_ecs_cluster" "tasks" {
  name = "${local.name}-tasks"
}

resource "aws_security_group" "task" {
  name_prefix = "${local.name}-ecs-run-"
  description = "Network access for deliberate one-off ECS runs"
  vpc_id      = aws_vpc.main.id

  egress {
    description = "PostgreSQL access within the VPC"
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = [var.vpc_cidr]
  }

  egress {
    description     = "HTTPS access within the VPC and to the S3 gateway"
    from_port       = 443
    to_port         = 443
    protocol        = "tcp"
    cidr_blocks     = [var.vpc_cidr]
    prefix_list_ids = [aws_vpc_endpoint.s3.prefix_list_id]
  }
}

data "aws_iam_policy_document" "task_execution_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "task_execution" {
  name               = "${local.name}-ecs-run-execution"
  assume_role_policy = data.aws_iam_policy_document.task_execution_assume.json
}

data "aws_iam_policy_document" "task_execution" {
  statement {
    sid       = "EcrAuthorization"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid       = "PullTaskImage"
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"]
    resources = [aws_ecr_repository.tasks.arn]
  }

  statement {
    sid       = "WriteTaskLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.tasks.arn}:*"]
  }
}

resource "aws_iam_role_policy" "task_execution" {
  name   = "${local.name}-ecs-run-execution"
  role   = aws_iam_role.task_execution.id
  policy = data.aws_iam_policy_document.task_execution.json
}

locals {
  common_task_environment = [
    { name = "DB_HOST", value = aws_db_instance.main.address },
    { name = "DB_PORT", value = tostring(aws_db_instance.main.port) },
    { name = "DB_NAME", value = var.db_name },
    { name = "DB_CA_FILE", value = var.db_ca_file },
    { name = "APP_REGION", value = var.aws_region },
  ]

  task_log_configuration = {
    logDriver = "awslogs"
    options = {
      awslogs-group         = aws_cloudwatch_log_group.tasks.name
      awslogs-region        = var.aws_region
      awslogs-stream-prefix = "one-off"
    }
  }
}

resource "aws_ecs_task_definition" "migration" {
  family                   = "${local.name}-migration"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "512"
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.migration_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name      = "migration"
    image     = var.app_image_identifier
    essential = true
    command   = ["node", "src/migration.ts"]
    environment = concat(local.common_task_environment, [
      { name = "MIGRATION_DB_SECRET_ARN", value = aws_secretsmanager_secret.migration.arn },
    ])
    logConfiguration = local.task_log_configuration
  }])
}

resource "aws_ecs_task_definition" "provision_roles" {
  family                   = "${local.name}-provision-roles"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "512"
  execution_role_arn       = aws_iam_role.task_execution.arn
  task_role_arn            = aws_iam_role.provision_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name      = "provision-roles"
    image     = var.app_image_identifier
    essential = true
    command   = ["node", "src/provision-roles.ts"]
    environment = concat(local.common_task_environment, [
      { name = "MASTER_DB_SECRET_ARN", value = local.db_secret_arn },
      { name = "DB_SECRET_ARN", value = aws_secretsmanager_secret.app.arn },
      { name = "MIGRATION_DB_SECRET_ARN", value = aws_secretsmanager_secret.migration.arn },
      { name = "APP_DB_ROLE", value = var.app_db_role },
      { name = "MIGRATION_DB_ROLE", value = var.migration_db_role },
    ])
    logConfiguration = local.task_log_configuration
  }])
}
