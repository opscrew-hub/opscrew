output "url" {
  description = "Public URL of the app."
  value       = var.domain != "" ? "https://${var.domain}" : (var.workers_dev_subdomain != "" ? "https://${var.worker}.${var.workers_dev_subdomain}.workers.dev" : "")
}
