output "volume_id" {
  value       = digitalocean_volume.main.id
  description = "DigitalOcean block storage volume ID."
}

output "device_path" {
  value       = "/dev/disk/by-id/scsi-0DO_Volume_${digitalocean_volume.main.name}"
  description = "Expected Linux device path of the attached DigitalOcean volume (to confirm live)."
}
