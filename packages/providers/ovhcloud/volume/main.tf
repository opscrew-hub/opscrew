resource "ovh_cloud_storage_block_volume" "main" {
  service_name = var.project_id
  region_name  = var.location
  name         = var.name
  size         = var.size_gb
  type         = "high-speed"
}
