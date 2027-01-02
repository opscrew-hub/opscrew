variable "name" {
  description = "Server name; also names its security group (opscrew-<name>) and SSH key (<name>-deploy)."
  type        = string
}

variable "project_id" {
  description = "Id of the Public Cloud project that holds the server, its security group and its SSH key."
  type        = string
}

variable "location" {
  description = "OVHcloud Public Cloud region, for example GRA11."
  type        = string
}

variable "server_type" {
  description = "OVHcloud model (flavor name) of the server, for example d2-4; its id is looked up in the region."
  type        = string
}

variable "image" {
  description = "Name of the operating system image at OVHcloud (Ubuntu 24.04); its id is looked up in the region."
  type        = string
}

variable "ssh_public_key" {
  description = "Public half of the OpsCrew deploy key (ssh-ed25519 ...)."
  type        = string
}

variable "check_key_line" {
  description = "The scheduled check's authorized_keys line for the deploy user (its key, restricted to OpsCrew's read-only command for the disk and the scheduled snapshots), written at the first boot; empty for none."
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

variable "web" {
  description = "Whether the server serves the web: false leaves ports 80 and 443 closed, in the security group and in ufw."
  type        = bool
  default     = true
}

variable "wireguard_port" {
  description = "UDP port of the app's private WireGuard network, open to everyone; null for none."
  type        = number
  default     = null
}

variable "ssh_key_id" {
  description = "Name of the deploy key when another server of the app or the root module already holds it (OVHcloud names an SSH key by its name, unique in the project); null creates the key here."
  type        = string
  default     = null
}

variable "public_ports" {
  description = "Additional public TCP/UDP ports opened on the server firewall (0.0.0.0/0 and ::/0)."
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

variable "private_interface" {
  description = "The server's interface in the app's private network behind a load balancer: the network's and the subnet's id, the network's region and the server's address; null for none."
  type = object({
    network_id = string
    subnet_id  = string
    location   = string
    ip         = string
  })
  default = null
}

variable "load_balancer_cidr" {
  description = "Addresses of the app's load balancer in the private network, which reach app-proxy on TCP 18090; null without a load balancer."
  type        = string
  default     = null
}

variable "load_balancer_health_port" {
  description = "Further TCP port of the load balancer's health check (18091 with the health gate), for load_balancer_cidr only."
  type        = number
  default     = null
}

variable "volume_ids" {
  description = "Additional OVHcloud block storage volume IDs attached to this instance."
  type        = list(string)
  default     = []
}
