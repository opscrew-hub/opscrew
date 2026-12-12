resource "ionoscloud_volume" "main" {
  datacenter_id = split("/", var.server_id)[0]
  server_id     = split("/", var.server_id)[1]
  name          = var.name
  size          = var.size_gb
  disk_type     = "SSD Standard"
  bus           = "VIRTIO"
  expose_serial = true
}
