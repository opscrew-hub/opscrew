resource "linode_volume" "main" {
  label     = var.label
  region    = var.region
  size      = var.size_gb
  linode_id = var.linode_id
  tags      = var.tags
}
