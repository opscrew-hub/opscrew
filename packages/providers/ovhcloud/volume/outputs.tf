output "volume_id" {
  value       = ovh_cloud_storage_block_volume.main.id
  description = "OVHcloud block storage volume UUID."
}

output "device_path" {
  value       = "/dev/disk/by-id/virtio-${substr(ovh_cloud_storage_block_volume.main.id, 0, 20)}"
  description = "Expected Linux device path of the attached OVHcloud block volume by VirtIO serial (to confirm live)."
}
