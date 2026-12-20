package main

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// ════════════════════════════════════════════════════════════════════════════
// models.go — the control-plane job contract for Morpheus (JSON camelCase, built by
// web/lib/providers/hyperv/jobs.ts → MorpheusCloneSpec) and its validation.
// ════════════════════════════════════════════════════════════════════════════

// CreateDesktopRequest is the `spec` of a create_desktop job: the provision context of a
// Morpheus pool (morpheus_config on vdi_pools) plus the generated name and pool sizing.
// No credentials — the agent holds its own appliance account.
//
// Numbers decode as flexInt (number OR quoted number) and string ids as flexString, so one
// oddly-typed field fails THIS job's validation instead of the whole check-in decode.
type CreateDesktopRequest struct {
	Provider       string      `json:"provider"` // "morpheus" — anything else is refused
	Name           string      `json:"name"`
	ZoneID         flexInt     `json:"zoneId"` // cloud
	SiteID         flexInt     `json:"siteId"` // group
	LayoutID       flexInt     `json:"layoutId"`
	PlanID         flexInt     `json:"planId"`
	ImageID        flexInt     `json:"imageId"`   // virtual image
	NetworkID      flexString  `json:"networkId"` // e.g. "network-2" (string ids on VME)
	DatastoreID    flexInt     `json:"datastoreId"`
	StorageTypeID  *flexInt    `json:"storageTypeId"` // null = appliance default
	RootVolumeGB   flexInt     `json:"rootVolumeGb"`
	ResourcePoolID *flexString `json:"resourcePoolId"` // e.g. "pool-1"; null = omit
	UEFI           bool        `json:"uefi"`
	SecureBoot     bool        `json:"secureBoot"`
	TPM            bool        `json:"tpm"`
	Cores          flexInt     `json:"cores"`    // 0 = keep the plan's
	MemoryMB       flexInt     `json:"memoryMb"` // 0 = keep the plan's
}

// flexString accepts a JSON string or number (VME mixes "network-2" style ids with plain
// numbers, and a control plane may send either). null decodes to "".
type flexString string

func (f *flexString) UnmarshalJSON(b []byte) error {
	s := strings.TrimSpace(string(b))
	if s == "null" || s == "" {
		*f = ""
		return nil
	}
	if strings.HasPrefix(s, `"`) {
		var v string
		if err := json.Unmarshal(b, &v); err != nil {
			return err
		}
		*f = flexString(v)
		return nil
	}
	if _, err := strconv.ParseFloat(s, 64); err != nil {
		return fmt.Errorf("expected a string or number id, got %s", s)
	}
	*f = flexString(s)
	return nil
}

// hostnameLabel: RFC-1035-ish — letters/digits/hyphen, no leading/trailing hyphen (dots
// allowed so an FQDN-style name passes). Same rule as proxmox-agent.
var hostnameLabel = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$`)

// safeID: the characters VME string ids use ("network-2", "pool-1", "1234").
var safeID = regexp.MustCompile(`^[A-Za-z0-9._:-]+$`)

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

func validateStringID(field, v string) error {
	if v == "" {
		return fmt.Errorf("%s is required", field)
	}
	if len(v) > MaxIDLength || !safeID.MatchString(v) {
		return fmt.Errorf("%s has invalid characters or length", field)
	}
	return nil
}

// validate rejects a malformed spec BEFORE anything reaches the appliance (project rule:
// validate all input; a bad id would otherwise surface as an opaque 400 mid-provision).
func (r *CreateDesktopRequest) validate() error {
	if r.Provider != "morpheus" {
		return fmt.Errorf("spec provider is %q, expected \"morpheus\" (wrong pool type routed to this agent)", r.Provider)
	}
	if err := validateName(r.Name); err != nil {
		return err
	}
	for field, v := range map[string]flexInt{
		"zoneId": r.ZoneID, "siteId": r.SiteID, "layoutId": r.LayoutID,
		"planId": r.PlanID, "imageId": r.ImageID, "datastoreId": r.DatastoreID,
	} {
		if v <= 0 {
			return fmt.Errorf("%s must be a positive id (got %d)", field, v)
		}
	}
	if err := validateStringID("networkId", string(r.NetworkID)); err != nil {
		return err
	}
	if r.ResourcePoolID != nil && *r.ResourcePoolID != "" {
		if err := validateStringID("resourcePoolId", string(*r.ResourcePoolID)); err != nil {
			return err
		}
	}
	if r.StorageTypeID != nil && *r.StorageTypeID <= 0 {
		return fmt.Errorf("storageTypeId must be a positive id or null")
	}
	if r.RootVolumeGB <= 0 || r.RootVolumeGB > MaxRootVolumeGB {
		return fmt.Errorf("rootVolumeGb must be 1..%d", MaxRootVolumeGB)
	}
	if r.Cores < 0 || r.Cores > MaxCores {
		return fmt.Errorf("cores must be 0..%d", MaxCores)
	}
	if r.MemoryMB < 0 || r.MemoryMB > MaxMemoryMB {
		return fmt.Errorf("memoryMb must be 0..%d", MaxMemoryMB)
	}
	return nil
}

// parseInstanceID parses the vmId a delete/power/refresh job targets. Morpheus instance ids
// are positive integers; we keep them as strings on the wire (the web/report contract).
func parseInstanceID(s string) (int64, error) {
	id, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
	if err != nil || id <= 0 {
		return 0, fmt.Errorf("instance id %q is not a positive integer", s)
	}
	return id, nil
}
