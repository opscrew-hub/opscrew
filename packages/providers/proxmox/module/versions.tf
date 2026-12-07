# Research R9.1: the live pass confirms `bpg/proxmox` = 0.125.1 resolves cleanly under `tofu init`
# from the OpenTofu registry as well as Terraform's registry.
terraform {
  required_version = ">= 1.6.0"

  required_providers {
    proxmox = {
      source  = "bpg/proxmox"
      version = "= 0.125.1"
    }
  }
}
