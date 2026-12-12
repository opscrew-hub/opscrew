resource "scaleway_block_volume" "main" {
  name       = var.name
  zone       = var.zone
  size_in_gb = var.size_gb
  iops       = 5000
  tags       = var.tags
}
