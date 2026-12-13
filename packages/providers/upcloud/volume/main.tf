resource "upcloud_storage" "main" {
  size   = var.size_gb
  tier   = "maxiops"
  title  = var.title
  zone   = var.zone
  labels = var.labels
}
