output "volume_id" {
  value       = ionoscloud_volume.main.id
  description = "IONOS Cloud volume UUID."
}

output "device_path" {
  value       = "/dev/disk/by-id/virtio-${substr(replace(ionoscloud_volume.main.id, "-", ""), 0, 20)}"
  description = "Expected Linux device path of the attached IONOS Cloud volume by VirtIO serial (to confirm live)."
}
