resource "aws_secretsmanager_secret" "app" {
  name                    = "${local.name}/application-database"
  description             = "Application database credential populated by the provisioning task"
  recovery_window_in_days = 7

  lifecycle {
    precondition {
      condition = alltrue([
        for arn in values(var.app_secret_arns) :
        !startswith(arn, local.db_secret_arn) && !startswith(arn, aws_secretsmanager_secret.migration.arn)
      ])
      error_message = "app_secret_arns must not name the RDS master or migration secret."
    }
  }
}

resource "aws_secretsmanager_secret" "migration" {
  name                    = "${local.name}/migration-database"
  description             = "Migration database credential populated by the provisioning task"
  recovery_window_in_days = 7
}

data "aws_iam_policy_document" "task_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "migration_task" {
  name               = "${local.name}-migration-task"
  assume_role_policy = data.aws_iam_policy_document.task_assume.json
}

resource "aws_iam_role" "provision_task" {
  name               = "${local.name}-provision-task"
  assume_role_policy = data.aws_iam_policy_document.task_assume.json
}

data "aws_iam_policy_document" "migration_task" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.migration.arn]
  }
}

resource "aws_iam_role_policy" "migration_task" {
  name   = "${local.name}-migration-secret"
  role   = aws_iam_role.migration_task.id
  policy = data.aws_iam_policy_document.migration_task.json
}

data "aws_iam_policy_document" "provision_task" {
  statement {
    sid       = "ReadMasterCredential"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [local.db_secret_arn]
  }

  statement {
    sid       = "WriteProvisionedCredentials"
    actions   = ["secretsmanager:PutSecretValue"]
    resources = [aws_secretsmanager_secret.app.arn, aws_secretsmanager_secret.migration.arn]
  }

  statement {
    sid    = "DenyMasterCredentialMutation"
    effect = "Deny"
    actions = [
      "secretsmanager:PutSecretValue",
      "secretsmanager:UpdateSecret",
      "secretsmanager:UpdateSecretVersionStage",
      "secretsmanager:DeleteSecret",
      "secretsmanager:RestoreSecret",
      "secretsmanager:RotateSecret",
      "secretsmanager:CancelRotateSecret",
      "secretsmanager:PutResourcePolicy",
      "secretsmanager:DeleteResourcePolicy",
      "secretsmanager:TagResource",
      "secretsmanager:UntagResource",
      "secretsmanager:ReplicateSecretToRegions",
      "secretsmanager:RemoveRegionsFromReplication",
      "secretsmanager:StopReplicationToReplica",
    ]
    resources = [local.db_secret_arn]
  }
}

resource "aws_iam_role_policy" "provision_task" {
  name   = "${local.name}-provision-secret"
  role   = aws_iam_role.provision_task.id
  policy = data.aws_iam_policy_document.provision_task.json
}

check "app_secret_arns_are_unprotected" {
  assert {
    condition = alltrue([
      for arn in values(var.app_secret_arns) :
      !startswith(arn, local.db_secret_arn) && !startswith(arn, aws_secretsmanager_secret.migration.arn)
    ])
    error_message = "app_secret_arns must not name the RDS master or migration secret."
  }
}
