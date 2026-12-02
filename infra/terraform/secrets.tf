resource "aws_secretsmanager_secret" "app" {
  name        = "${local.name}-db-app"
  description = "Application database credentials. The value is written later by the role provisioning one-off job."
}

resource "aws_secretsmanager_secret" "migration" {
  name        = "${local.name}-db-migration"
  description = "Migration database credentials. The value is written later by the role provisioning one-off job."
}

# Migration job role: read the migration secret only.
data "aws_iam_policy_document" "migration_job" {
  statement {
    sid       = "ReadMigrationSecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.migration.arn]
  }
}

resource "aws_iam_role_policy" "migration_job" {
  name   = "${local.name}-migration-job"
  role   = aws_iam_role.migration_job.id
  policy = data.aws_iam_policy_document.migration_job.json
}

# Role provisioning job role: read the master secret, write the two new secrets.
data "aws_iam_policy_document" "provision_job" {
  statement {
    sid       = "ReadMasterSecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [local.master_db_secret_arn]
  }

  statement {
    sid       = "WriteRoleSecrets"
    actions   = ["secretsmanager:PutSecretValue"]
    resources = [aws_secretsmanager_secret.app.arn, aws_secretsmanager_secret.migration.arn]
  }
}

resource "aws_iam_role_policy" "provision_job" {
  name   = "${local.name}-provision-job"
  role   = aws_iam_role.provision_job.id
  policy = data.aws_iam_policy_document.provision_job.json
}
