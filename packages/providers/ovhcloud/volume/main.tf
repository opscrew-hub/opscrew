# ovh_cloud_storage_block_volume has no labels/tags argument in ovh/ovh 2.25.0.
resource "ovh_cloud_storage_block_volume" "main" {
  service_name = var.project_id
  region       = var.location
  name         = var.name
  size         = var.size_gb
  volume_type  = "HIGH_SPEED"
}
