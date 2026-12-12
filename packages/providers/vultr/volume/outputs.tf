output "volume_id" {
  value       = vultr_block_storage.main.id
  description = "Vultr block storage volume ID."
}

output "device_path" {
  value       = "/dev/disk/by-id/virtio-${vultr_block_storage.main.mount_id}"
  description = "Expected Linux device path of the attached Vultr block storage volume (to confirm live)."
}
