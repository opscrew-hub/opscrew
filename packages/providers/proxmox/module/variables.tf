variable "name" {
  description = "VM name on the Proxmox VE node (also names the VM firewall wish)."
  type        = string
}

variable "server_type" {
  description = "VM size tag in the form c<cores>-m<GiB>-d<GiB>, for example c2-m4-d40."
  type        = string

  validation {
    condition = can(regex("^c([1-9][0-9]*)-m([1-9][0-9]*)-d([1-9][0-9]*)$", var.server_type)) && (
      tonumber(regex("^c([1-9][0-9]*)-m([1-9][0-9]*)-d([1-9][0-9]*)$", var.server_type)[0]) >= 1 &&
      tonumber(regex("^c([1-9][0-9]*)-m([1-9][0-9]*)-d([1-9][0-9]*)$", var.server_type)[0]) <= 128 &&
      tonumber(regex("^c([1-9][0-9]*)-m([1-9][0-9]*)-d([1-9][0-9]*)$", var.server_type)[1]) >= 1 &&
      tonumber(regex("^c([1-9][0-9]*)-m([1-9][0-9]*)-d([1-9][0-9]*)$", var.server_type)[1]) <= 1024 &&
      tonumber(regex("^c([1-9][0-9]*)-m([1-9][0-9]*)-d([1-9][0-9]*)$", var.server_type)[2]) >= 10 &&
      tonumber(regex("^c([1-9][0-9]*)-m([1-9][0-9]*)-d([1-9][0-9]*)$", var.server_type)[2]) <= 16384
    )
    error_message = "server_type must match c<cores>-m<GiB>-d<GiB> (for example c2-m4-d40) with 1..128 cores, 1..1024 GiB RAM, and 10..16384 GiB disk."
  }
}

variable "image" {
  description = "Name of the prepared Proxmox VE Ubuntu cloud-init template tagged opscrew-template."
  type        = string
  default     = "opscrew-ubuntu-2404"
}

variable "address" {
  description = "VM IPv4 address with prefix length (for example 192.0.2.10/24), or \"dhcp\" (requires qemu-guest-agent in the template)."
  type        = string

  validation {
    condition     = var.address == "dhcp" || (strcontains(var.address, "/") && !strcontains(var.address, ":") && can(cidrhost(var.address, 0)))
    error_message = "address must be an IPv4 CIDR with prefix (for example 192.0.2.10/24) or \"dhcp\"."
  }
}

variable "gateway" {
  description = "IPv4 gateway for static addressing; leave empty when address is \"dhcp\"."
  type        = string
  default     = ""

  validation {
    condition     = var.gateway == "" || can(cidrhost("${var.gateway}/32", 0))
    error_message = "gateway must be an IPv4 address (for example 192.0.2.1) or empty when using DHCP."
  }
}

variable "admin_ssh_public_key" {
  description = "Public SSH key placed on the ubuntu admin account through Proxmox VE's cloud-init drive for OpsCrew's own-server host plan."
  type        = string
}

variable "deploy_ssh_public_key" {
  description = "Public half of OpsCrew's deploy key (shared server variable; installed on the VM by the own-server host plan over SSH, never via Proxmox snippets)."
  type        = string
  default     = ""
}

variable "ssh_allowed_cidrs" {
  description = "Networks allowed to reach SSH (port 22); empty for no SSH rule (public SSH closed)."
  type        = list(string)
  default     = ["0.0.0.0/0", "::/0"]
}

variable "http_allowed_cidrs" {
  description = "Networks allowed to reach HTTP/HTTPS (ports 80 and 443)."
  type        = list(string)
  default     = ["0.0.0.0/0", "::/0"]
}

variable "app_tag" {
  description = "App tag placed on the VM (for example opscrew-app-shop) so OpsCrew finds the app's servers."
  type        = string
}

variable "web" {
  description = "Whether the VM serves HTTP/HTTPS traffic: false omits ports 80 and 443 from wanted_firewall."
  type        = bool
  default     = true
}

variable "wireguard_port" {
  description = "Optional UDP port for the app's private WireGuard network; null for none."
  type        = number
  default     = null
}

variable "public_ports" {
  description = "Additional public TCP/UDP ports opened in wanted_firewall (0.0.0.0/0 and ::/0)."
  type = list(object({
    port     = number
    protocol = string
  }))
  default = []

  validation {
    condition = alltrue([
      for p in var.public_ports :
      p.port >= 1 && p.port <= 65535 && floor(p.port) == p.port && contains(["tcp", "udp"], p.protocol)
    ])
    error_message = "Each entry in public_ports must have a whole-number port from 1 to 65535 and protocol \"tcp\" or \"udp\"."
  }
}

variable "pool_id" {
  description = "Proxmox VE resource pool that confines OpsCrew's VMs (least-privilege ACL scope)."
  type        = string
  default     = "opscrew"
}

variable "template_tag" {
  description = "Tag identifying prepared OpsCrew templates on the Proxmox VE node."
  type        = string
  default     = "opscrew-template"
}
