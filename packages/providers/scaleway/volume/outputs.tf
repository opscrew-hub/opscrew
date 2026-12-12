output "volume_id" {
  value       = scaleway_block_volume.main.id
  description = "Scaleway block storage volume ID (zonal)."
}

output "device_path" {
  value       = "/dev/disk/by-id/scsi-0SCW_b_ssd_volume-${split("/", scaleway_block_volume.main.id)[1]}"
  description = "Expected Linux device path of the attached Scaleway block volume (to confirm live)."
}
