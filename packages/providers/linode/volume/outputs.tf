output "volume_id" {
  value       = tostring(linode_volume.main.id)
  description = "Linode block storage volume ID."
}

output "device_path" {
  value       = linode_volume.main.filesystem_path
  description = "Linux device path of the attached Linode volume."
}
