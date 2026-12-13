output "volume_id" {
  value       = upcloud_storage.main.id
  description = "UpCloud storage UUID."
}

output "device_path" {
  value       = "/dev/disk/by-id/virtio-${substr(replace(upcloud_storage.main.id, "-", ""), 0, 20)}"
  description = "Expected Linux device path of the attached UpCloud storage by VirtIO serial (to confirm live)."
}
