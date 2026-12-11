resource "hcloud_volume" "main" {
  name              = var.name
  size              = var.size_gb
  location          = var.location
  delete_protection = var.delete_protection
  labels            = var.labels
}

resource "hcloud_volume_attachment" "main" {
  volume_id = hcloud_volume.main.id
  server_id = var.server_id
  automount = false
}
