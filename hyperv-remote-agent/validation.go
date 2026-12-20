package main

import (
	"fmt"
	"regexp"
	"strings"
)

var validNameRegex = regexp.MustCompile(`^[a-zA-Z0-9\-]+$`)
var guidRegex = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// localDriveRegex requires a drive-letter path (e.g. C:\...). CSV volumes mount
// locally too (C:\ClusterStorage\...), so this still allows clustered goldens.
var localDriveRegex = regexp.MustCompile(`^[A-Za-z]:\\`)

func validateGuid(id string) error {
	if !guidRegex.MatchString(id) {
		return fmt.Errorf("invalid ID format — must be a GUID")
	}
	return nil
}

func validateVmName(name string) error {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > MaxNameLength {
		return fmt.Errorf("name is required and must be %d chars or fewer", MaxNameLength)
	}
	if !validNameRegex.MatchString(name) {
		return fmt.Errorf("name must contain only alphanumeric characters and hyphens")
	}
	return nil
}

func validateDescription(desc *string) error {
	if desc != nil && len(*desc) > MaxDescriptionLength {
		return fmt.Errorf("description must be %d chars or fewer", MaxDescriptionLength)
	}
	return nil
}

func validateCreateVm(req CreateVmRequest) error {
	if err := validateVmName(req.Name); err != nil {
		return err
	}
	if req.MemoryMB < MinVmMemoryMB || req.MemoryMB > MaxVmMemoryMB {
		return fmt.Errorf("memory must be between %d and %d MB", MinVmMemoryMB, MaxVmMemoryMB)
	}
	if req.CpuCount < MinVmCpuCount || req.CpuCount > MaxVmCpuCount {
		return fmt.Errorf("CPU count must be between %d and %d", MinVmCpuCount, MaxVmCpuCount)
	}
	if strings.TrimSpace(req.TemplateId) == "" {
		return fmt.Errorf("templateId is required")
	}
	return nil
}

func validateCreateTemplate(req CreateTemplateRequest) error {
	if err := validateVmName(req.Name); err != nil {
		return err
	}
	if err := validateGuid(req.SourceVmId); err != nil {
		return fmt.Errorf("sourceVmId must be a valid GUID")
	}
	return nil
}

func validateCreateSnapshot(req CreateSnapshotRequest) error {
	name := strings.TrimSpace(req.Name)
	if name == "" || len(name) > MaxNameLength {
		return fmt.Errorf("name is required and must be %d chars or fewer", MaxNameLength)
	}
	if err := validateDescription(req.Description); err != nil {
		return err
	}
	return nil
}

// validateComputerName enforces the Windows NetBIOS computer-name rules: 1-15
// chars, letters/digits/hyphens only, not all-numeric. The desktop name becomes
// BOTH the Hyper-V VM name and the guest's ComputerName (set via offline reg
// edit), so it must be a legal computer name, not just a legal VM name.
func validateComputerName(name string) error {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > MaxComputerNameLength {
		return fmt.Errorf("name is required and must be %d chars or fewer (Windows computer-name limit)", MaxComputerNameLength)
	}
	if !validNameRegex.MatchString(name) {
		return fmt.Errorf("name must contain only alphanumeric characters and hyphens")
	}
	allDigits := true
	for _, c := range name {
		if c < '0' || c > '9' {
			allDigits = false
			break
		}
	}
	if allDigits {
		return fmt.Errorf("name cannot be all digits")
	}
	return nil
}

// validateVhdxPath defends the golden-image path before it is embedded in a PS
// script. ps_escape already neutralizes single quotes; this rejects the rest of
// the shell/PS metacharacters as defense-in-depth, and requires a flat .vhd(x)
// parent (an .avhdx checkpoint disk would fail New-VHD anyway).
func validateVhdxPath(p string) error {
	t := strings.TrimSpace(p)
	if t == "" {
		return fmt.Errorf("goldenPath is required")
	}
	if len(t) > MaxPathLength {
		return fmt.Errorf("goldenPath is too long")
	}
	// Reject UNC / network paths. A remote ParentPath makes the Hyper-V host
	// authenticate OUTBOUND over SMB (machine-account NTLM leak/relay) and lets an
	// attacker control the base disk the clone boots from. Goldens must be LOCAL —
	// a drive-letter path (CSV volumes mount locally as C:\ClusterStorage\...).
	if strings.HasPrefix(t, `\\`) || strings.HasPrefix(t, `//`) {
		return fmt.Errorf("goldenPath must be a local path, not a UNC/network path")
	}
	if !localDriveRegex.MatchString(t) {
		return fmt.Errorf("goldenPath must be a local drive path (e.g. C:\\...)")
	}
	low := strings.ToLower(t)
	if !strings.HasSuffix(low, ".vhdx") && !strings.HasSuffix(low, ".vhd") {
		return fmt.Errorf("goldenPath must be a .vhdx file")
	}
	if strings.ContainsAny(t, "'\"`;|&$<>\r\n") {
		return fmt.Errorf("goldenPath contains invalid characters")
	}
	return nil
}

// validateDomainName: FQDN chars only (letters/digits/dots/hyphens).
func validateDomainName(d string) error {
	if len(d) > 255 {
		return fmt.Errorf("domain is too long")
	}
	for _, c := range d {
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') || c == '.' || c == '-'
		if !ok {
			return fmt.Errorf("domain contains invalid characters")
		}
	}
	return nil
}

// validateOuDn: defense-in-depth on the OU distinguished name before it reaches
// djoin via PowerShell — reject shell/PS metacharacters.
func validateOuDn(ou string) error {
	if len(ou) > MaxPathLength {
		return fmt.Errorf("machineOu is too long")
	}
	if strings.ContainsAny(ou, "'\"`;|&$<>\r\n") {
		return fmt.Errorf("machineOu contains invalid characters")
	}
	return nil
}

// validSamRegex bounds a sAMAccountName to a safe subset (AD forbids a longer list of
// metachars; this is intentionally stricter). No spaces, no LDAP/PS metachars.
var validSamRegex = regexp.MustCompile(`^[a-zA-Z0-9._-]+$`)

// validateSam: AD login name — required, <=20 chars, safe charset.
func validateSam(s string) error {
	s = strings.TrimSpace(s)
	if s == "" || len(s) > MaxSamAccountNameLength {
		return fmt.Errorf("sAMAccountName is required and must be %d chars or fewer", MaxSamAccountNameLength)
	}
	if !validSamRegex.MatchString(s) {
		return fmt.Errorf("sAMAccountName may contain only letters, digits, dot, underscore, hyphen")
	}
	return nil
}

// validateUpn: user@domain, safe charset, exactly one '@'.
func validateUpn(u string) error {
	u = strings.TrimSpace(u)
	if u == "" || len(u) > MaxUpnLength {
		return fmt.Errorf("userPrincipalName is required and must be %d chars or fewer", MaxUpnLength)
	}
	if strings.Count(u, "@") != 1 {
		return fmt.Errorf("userPrincipalName must be of the form user@domain")
	}
	for _, c := range u {
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			c == '.' || c == '-' || c == '_' || c == '@'
		if !ok {
			return fmt.Errorf("userPrincipalName contains invalid characters")
		}
	}
	return nil
}

// validateDisplayName: becomes the user's CN (CN=<display>) and is interpolated into a
// PS script — psEscape neutralizes quotes; this rejects DN/control metachars as
// defense-in-depth. Spaces, apostrophes, hyphens, periods are allowed (real names).
func validateDisplayName(d string) error {
	d = strings.TrimSpace(d)
	if d == "" || len(d) > MaxDisplayNameLength {
		return fmt.Errorf("displayName is required and must be %d chars or fewer", MaxDisplayNameLength)
	}
	if strings.ContainsAny(d, "\",;<>=+\\#\r\n") {
		return fmt.Errorf("displayName contains invalid characters")
	}
	return nil
}

// validateAdUserSpec validates a create_ad_user spec end-to-end before it reaches ADSI.
func validateAdUserSpec(spec adUserSpec) error {
	if err := validateSam(spec.Sam); err != nil {
		return err
	}
	if err := validateUpn(spec.Upn); err != nil {
		return err
	}
	if err := validateDisplayName(spec.DisplayName); err != nil {
		return err
	}
	if strings.TrimSpace(spec.UserOu) == "" {
		return fmt.Errorf("userOu is required")
	}
	if err := validateOuDn(spec.UserOu); err != nil { // reuse OU DN metachar guard
		return err
	}
	if len(spec.Groups) > MaxAdUserGroups {
		return fmt.Errorf("too many groups (max %d)", MaxAdUserGroups)
	}
	for _, g := range spec.Groups {
		if strings.TrimSpace(g) == "" {
			return fmt.Errorf("group DN cannot be empty")
		}
		if err := validateOuDn(g); err != nil { // group DN shares the OU DN rules
			return fmt.Errorf("invalid group DN")
		}
	}
	if err := validatePassword(spec.Password); err != nil {
		return err
	}
	return nil
}

// validatePassword bounds the admin-supplied initial password. AD enforces domain
// complexity itself; we only guard length + reject CONTROL characters, because the
// password reaches the child PowerShell via an environment variable and a CR/LF/NUL would
// corrupt the process environment (or smuggle extra entries).
func validatePassword(p string) error {
	if len(p) < MinTempPasswordLength || len(p) > MaxTempPasswordLength {
		return fmt.Errorf("password must be %d-%d characters", MinTempPasswordLength, MaxTempPasswordLength)
	}
	for _, c := range p {
		if c < 0x20 || c == 0x7f {
			return fmt.Errorf("password contains control characters")
		}
	}
	return nil
}

// validateGroupName: an AD group sAMAccountName/CN — required, <= MaxGroupNameLength,
// same safe charset as a sAMAccountName (no spaces / LDAP / PS metachars).
func validateGroupName(s string) error {
	s = strings.TrimSpace(s)
	if s == "" || len(s) > MaxGroupNameLength {
		return fmt.Errorf("group name is required and must be %d chars or fewer", MaxGroupNameLength)
	}
	if !validSamRegex.MatchString(s) {
		return fmt.Errorf("group name may contain only letters, digits, dot, underscore, hyphen")
	}
	return nil
}

// validateAdGroupSpec validates a create_ad_group spec before it reaches ADSI.
func validateAdGroupSpec(spec adGroupSpec) error {
	if err := validateGroupName(spec.Name); err != nil {
		return err
	}
	if strings.TrimSpace(spec.Ou) == "" {
		return fmt.Errorf("group OU is required")
	}
	if err := validateOuDn(spec.Ou); err != nil {
		return err
	}
	return nil
}

// validateSessionId: a guest session id is a small non-negative integer. Validated
// because it is interpolated into a PowerShell host variable before being passed to
// the guest's tsdiscon/logoff/msg via -ArgumentList.
func validateSessionId(s string) error {
	if s == "" || len(s) > MaxSessionIdDigits {
		return fmt.Errorf("invalid session id")
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return fmt.Errorf("session id must be numeric")
		}
	}
	return nil
}

// validateSessionMessage bounds the helpdesk popup text. The text is passed to the
// guest's msg.exe via -ArgumentList (not string-interpolated into code), but we still
// cap length and require non-empty.
func validateSessionMessage(s string) error {
	s = strings.TrimSpace(s)
	if s == "" {
		return fmt.Errorf("message text is required")
	}
	if len(s) > MaxSessionMessageLength {
		return fmt.Errorf("message must be %d chars or fewer", MaxSessionMessageLength)
	}
	return nil
}

func validateCreateDesktop(req CreateDesktopRequest) error {
	if err := validateComputerName(req.Name); err != nil {
		return err
	}
	if req.MemoryMB < MinVmMemoryMB || req.MemoryMB > MaxVmMemoryMB {
		return fmt.Errorf("memory must be between %d and %d MB", MinVmMemoryMB, MaxVmMemoryMB)
	}
	if req.CpuCount < MinVmCpuCount || req.CpuCount > MaxVmCpuCount {
		return fmt.Errorf("CPU count must be between %d and %d", MinVmCpuCount, MaxVmCpuCount)
	}
	if err := validateVhdxPath(req.GoldenPath); err != nil {
		return err
	}
	if req.Domain != "" {
		if err := validateDomainName(req.Domain); err != nil {
			return err
		}
		if req.MachineOu != "" {
			if err := validateOuDn(req.MachineOu); err != nil {
				return err
			}
		}
	}
	if req.VlanId < 0 || req.VlanId > 4094 {
		return fmt.Errorf("vlanId must be between 0 and 4094")
	}
	return nil
}
