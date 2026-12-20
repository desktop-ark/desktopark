package main

import (
	"fmt"
	"regexp"
)

// Centralized input validation for the agent's API (project convention: validate ALL
// user-supplied input). Proxmox params are URL-encoded (no shell-injection surface), but
// a VM name doubles as a DNS hostname and the VMID must be in range, so we still reject
// junk up front rather than forwarding it to the API.

// hostnameLabel: RFC-1035-ish — letters/digits/hyphen, no leading/trailing hyphen. We
// also allow dots so a FQDN-style name passes.
var hostnameLabel = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$`)

func validateName(name string) error {
	if name == "" {
		return fmt.Errorf("name is required")
	}
	if len(name) > MaxNameLength {
		return fmt.Errorf("name exceeds %d chars", MaxNameLength)
	}
	if !hostnameLabel.MatchString(name) {
		return fmt.Errorf("name must be a valid hostname (letters, digits, hyphen, dot)")
	}
	return nil
}

func validateVmid(vmid int) error {
	if vmid < MinVmid || vmid > MaxVmid {
		return fmt.Errorf("vmid %d out of range [%d, %d]", vmid, MinVmid, MaxVmid)
	}
	return nil
}
