output "volume_id" {
  value       = tostring(hcloud_volume.main.id)
  description = "Hetzner Cloud volume ID."
}

output "device_path" {
  value       = hcloud_volume.main.linux_device
  description = "Linux device path of the attached Hetzner Cloud volume."
}
