output "volume_id" {
  value       = scaleway_block_volume.main.id
  description = "Scaleway block storage volume ID (zonal)."
}

output "device_path" {
  # Scaleway SBS device path: https://www.scaleway.com/en/docs/block-storage/how-to/attach-a-volume/#identifying-devices
  value       = "/dev/disk/by-id/scsi-0SCW_sbs_volume-${split("/", scaleway_block_volume.main.id)[1]}"
  description = "Linux device path of the attached Scaleway SBS block volume."
}
