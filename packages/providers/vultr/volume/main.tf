# vultr_block_storage has no tags/labels argument besides `label`.
resource "vultr_block_storage" "main" {
  label                = var.label
  region               = var.region
  size_gb              = var.size_gb
  block_type           = "high_perf"
  attached_to_instance = var.instance_id
  live                 = true
}
