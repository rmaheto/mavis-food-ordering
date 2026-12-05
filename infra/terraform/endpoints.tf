resource "aws_security_group" "endpoints" {
  name_prefix = "${local.name}-endpoint-"
  description = "HTTPS endpoint access from application and ECS task groups"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "HTTPS from application security group"
    from_port       = 443
    to_port         = 443
    protocol        = "tcp"
    security_groups = [aws_security_group.app.id]
  }

  ingress {
    description     = "HTTPS from one-off execution security group"
    from_port       = 443
    to_port         = 443
    protocol        = "tcp"
    security_groups = [aws_security_group.task.id]
  }
}

resource "aws_vpc_endpoint" "interface" {
  for_each = toset(["secretsmanager", "ecr.api", "ecr.dkr", "logs"])

  vpc_id              = aws_vpc.main.id
  service_name        = "com.amazonaws.${var.aws_region}.${each.key}"
  vpc_endpoint_type   = "Interface"
  private_dns_enabled = true
  subnet_ids          = aws_subnet.private[*].id
  security_group_ids  = [aws_security_group.endpoints.id]

  tags = { Name = "${local.name}-${replace(each.key, ".", "-")}" }
}
