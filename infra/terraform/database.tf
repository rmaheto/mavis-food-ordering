resource "aws_db_parameter_group" "main" {
  name_prefix = "${local.name}-pg-"
  family      = var.db_parameter_group_family
  description = "PostgreSQL parameters for ${local.name}"

  parameter {
    name         = "rds.force_ssl"
    value        = "1"
    apply_method = "immediate"
  }

  lifecycle {
    create_before_destroy = true
  }
}
