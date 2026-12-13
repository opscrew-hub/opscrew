# ionoscloud_volume has no labels/tags argument in ionoscloud 6.7.42.
resource "ionoscloud_volume" "main" {
  datacenter_id = split("/", var.server_id)[0]
  server_id     = split("/", var.server_id)[1]
  name          = var.name
  size          = var.size_gb
  disk_type     = "ESSENTIAL"
  licence_type  = "OTHER"
  bus           = "VIRTIO"
  expose_serial = true
}
