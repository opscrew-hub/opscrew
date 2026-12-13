output "server_id" {
  description = "OVHcloud VPS service name (for example vps-xxxxxxxx.vps.ovh.net)."
  value       = ovh_vps.this.service_name
}

output "ipv4" {
  description = "Public IPv4 address assigned to the OVHcloud VPS."
  value       = length(local.vps_ipv4) > 0 ? local.vps_ipv4[0] : ""
}

output "ipv6" {
  description = "Public IPv6 address assigned to the OVHcloud VPS, or null when none is assigned."
  value       = length(local.vps_ipv6) > 0 ? local.vps_ipv6[0] : null
}

output "admin_user" {
  description = "Default admin login on Ubuntu 24.04 OVHcloud VPS images, used by OpsCrew's host plans."
  value       = "ubuntu"
}
