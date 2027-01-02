terraform {
  required_version = ">= 1.6.0"

  required_providers {
    fixturecloud = {
      source  = "opscrew-fixtures/fixturecloud"
      version = "~> 1.0"
    }
  }
}
