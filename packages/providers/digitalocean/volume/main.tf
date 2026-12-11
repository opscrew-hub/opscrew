resource "digitalocean_volume" "main" {
  name   = var.name
  region = var.region
  size   = var.size_gb
  tags   = var.tags
}

resource "digitalocean_volume_attachment" "main" {
  droplet_id = var.droplet_id
  volume_id  = digitalocean_volume.main.id
}
