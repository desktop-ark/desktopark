package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"math/big"
	"strings"
)

// ──────────────────────────── Active Directory: user + group provisioning ────────────────────────────
//
// The agent runs ON a domain-joined host as its service account (e.g.
// CORP\svc-vdi-agent). Because it runs LOCALLY, an ADSI bind to the DC is a
// SINGLE hop with the service account's own token — no double-hop, no credential
// delegation, and no RSAT ActiveDirectory module (not installed on Hyper-V hosts).
// The service account needs "Create User Objects" on the target OU and write access
// to each grant group's membership.
//
// Everything here is GATED behind AGENT_AD_USERS_ENABLED and mirrors adRemoveComputer's
// style: ADSI / System.DirectoryServices, LDAP-filter-safe inputs (pre-validated), and
// loud logging. Deletion is SOFT (disable, userAccountControl 514) — never DeleteTree.

// adUserResult is the parsed stdout of the create script.
type adUserResult struct {
	Dn string `json:"dn"`
}

// adCreateUser creates an ENABLED domain user in spec.UserOu, sets the caller-generated
// initial password, and adds it to each group in spec.Groups (those groups are mapped to
// the pool desktops' local "Remote Desktop Users" by a GPO on the pool OU, which is what
// actually grants RDP logon). The password is handed to the child powershell via an
// ENVIRONMENT VARIABLE, never argv. Returns the new user's distinguishedName.
func (a *agent) adCreateUser(ctx context.Context, spec adUserSpec, password string) (string, error) {
	if err := validateAdUserSpec(spec); err != nil {
		return "", err
	}
	// Group DNs are DN-validated (no PS/LDAP metachars) — build a best-effort sequence
	// of .Add() calls that run after the user object exists (needs its $dn). Dedupe +
	// IsMember-guard each add so a shared central group passed once per pool (or a job
	// retry) is a no-op instead of a hard "already a member" throw.
	groupBlock := ""
	seenGroups := map[string]bool{}
	for _, g := range spec.Groups {
		if seenGroups[g] {
			continue
		}
		seenGroups[g] = true
		// Bind the group DN as DATA in a single-quoted literal, then reference the var
		// inside the double-quoted LDAP path — psEscape only protects single-quoted context.
		groupBlock += "$grpDn = '" + psEscape(g) + "'\n" +
			"$grp = [ADSI]\"LDAP://$grpDn\"\n" +
			"if (-not $grp.IsMember(\"LDAP://$dn\")) { $grp.Add(\"LDAP://$dn\") }\n"
	}
	// pwdLastSet = 0 forces "user must change password at next logon", so the admin-
	// supplied initial password is a single-use throwaway. Applied after the account is
	// enabled (UAC 512) so it isn't clobbered by the enable commit.
	mustChangeBlock := ""
	if spec.MustChangePassword {
		mustChangeBlock = "$u.Put('pwdLastSet', 0)\n$u.CommitChanges()\n"
	}
	script := `
$ouDn = '` + psEscape(spec.UserOu) + `'
$ou  = [ADSI]"LDAP://$ouDn"
$sam = '` + psEscape(spec.Sam) + `'
$s = New-Object System.DirectoryServices.DirectorySearcher($ou)
$s.Filter = "(sAMAccountName=$sam)"
if ($s.FindOne()) { throw "user $sam already exists" }
$u = $ou.Create('user', 'CN=` + psEscape(spec.DisplayName) + `')
$u.Put('sAMAccountName', $sam)
$u.Put('userPrincipalName', '` + psEscape(spec.Upn) + `')
$u.Put('displayName', '` + psEscape(spec.DisplayName) + `')
$u.CommitChanges()
$u.Invoke('SetPassword', $env:VDI_NEW_USER_PW)
$u.Put('userAccountControl', 512)
$u.CommitChanges()
` + mustChangeBlock + `$dn = $u.distinguishedName
` + groupBlock + `
[PSCustomObject]@{ dn = $dn } | ConvertTo-Json -Compress
`
	out, err := psExecEnv(ctx, script, PSMutationTimeout, map[string]string{"VDI_NEW_USER_PW": password})
	if err != nil {
		return "", fmt.Errorf("adCreateUser failed: %w", err)
	}
	var res adUserResult
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &res); err != nil {
		return "", fmt.Errorf("adCreateUser: could not parse result: %w", err)
	}
	if res.Dn == "" {
		return "", fmt.Errorf("adCreateUser: no distinguishedName returned")
	}
	return res.Dn, nil
}

// adDisableUser SOFT-deletes a user: sets ACCOUNTDISABLE (userAccountControl 514) so the
// object and its SID survive and are recoverable — NEVER DeleteTree. Idempotent: a user
// that's already gone is treated as success.
func (a *agent) adDisableUser(ctx context.Context, sam string) error {
	if err := validateSam(sam); err != nil {
		return err
	}
	script := `
$sam = '` + psEscape(sam) + `'
$s = New-Object System.DirectoryServices.DirectorySearcher
$s.Filter = "(&(objectClass=user)(sAMAccountName=$sam))"
$r = $s.FindOne()
if (-not $r) { 'notfound'; return }
$u = $r.GetDirectoryEntry()
$u.Put('userAccountControl', 514)
$u.CommitChanges()
'ok'
`
	out, err := psExec(ctx, script, PSMutationTimeout)
	if err != nil {
		return fmt.Errorf("adDisableUser failed: %w", err)
	}
	switch strings.TrimSpace(out) {
	case "ok":
		logLine("info", "AD user disabled", map[string]any{"sam": sam})
	case "notfound":
		logLine("info", "AD user not found (already gone)", map[string]any{"sam": sam})
	default:
		logLine("warn", "AD user disable: unexpected result", map[string]any{"sam": sam, "out": strings.TrimSpace(out)})
	}
	return nil
}

// adGroupResult is the parsed stdout of the group-create script.
type adGroupResult struct {
	Dn string `json:"dn"`
}

// adCreateGroup creates a GLOBAL SECURITY group (sAMAccountName + CN = spec.Name) in
// spec.Ou. The admin then GPO-maps it ONCE to the pool desktops' local "Remote Desktop
// Users", so membership grants RDP logon to that pool. A name collision throws (surfaced
// as a failed job) rather than duplicating. Returns the new group's distinguishedName.
// groupType -2147483646 = 0x80000002 (GLOBAL | SECURITY_ENABLED).
func (a *agent) adCreateGroup(ctx context.Context, spec adGroupSpec) (string, error) {
	if err := validateAdGroupSpec(spec); err != nil {
		return "", err
	}
	script := `
$ouDn = '` + psEscape(spec.Ou) + `'
$ou  = [ADSI]"LDAP://$ouDn"
$sam = '` + psEscape(spec.Name) + `'
$s = New-Object System.DirectoryServices.DirectorySearcher($ou)
$s.Filter = "(sAMAccountName=$sam)"
if ($s.FindOne()) { throw "group $sam already exists" }
$g = $ou.Create('group', 'CN=` + psEscape(spec.Name) + `')
$g.Put('sAMAccountName', $sam)
$g.Put('groupType', -2147483646)
$g.CommitChanges()
$dn = $g.distinguishedName
[PSCustomObject]@{ dn = $dn } | ConvertTo-Json -Compress
`
	out, err := psExec(ctx, script, PSMutationTimeout)
	if err != nil {
		return "", fmt.Errorf("adCreateGroup failed: %w", err)
	}
	var res adGroupResult
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &res); err != nil {
		return "", fmt.Errorf("adCreateGroup: could not parse result: %w", err)
	}
	if res.Dn == "" {
		return "", fmt.Errorf("adCreateGroup: no distinguishedName returned")
	}
	return res.Dn, nil
}

// adSetGroupMembership adds (add=true) or removes (add=false) the user with sAMAccountName
// sam into/out of the group at groupDn — the (un)assign-to-pool op for an EXISTING user.
// IsMember gates the change so it's idempotent AND locale-independent (no parsing of
// localized COM error text): a redundant add/remove is a no-op, so a job retry never fails.
func (a *agent) adSetGroupMembership(ctx context.Context, groupDn, sam string, add bool) error {
	if err := validateOuDn(groupDn); err != nil { // group DN shares the OU DN metachar guard
		return fmt.Errorf("invalid group DN")
	}
	if err := validateSam(sam); err != nil {
		return err
	}
	// Emit exactly the branch we want — keeps the desired action out of a PS bool.
	action := `if ($grp.IsMember("LDAP://$userDn")) { $grp.Remove("LDAP://$userDn"); 'ok' } else { 'noop' }`
	if add {
		action = `if (-not $grp.IsMember("LDAP://$userDn")) { $grp.Add("LDAP://$userDn"); 'ok' } else { 'noop' }`
	}
	script := `
$sam = '` + psEscape(sam) + `'
$s = New-Object System.DirectoryServices.DirectorySearcher
$s.Filter = "(&(objectClass=user)(sAMAccountName=$sam))"
$r = $s.FindOne()
if (-not $r) { throw "user $sam not found" }
$userDn = $r.Properties['distinguishedname'][0]
$grpDn = '` + psEscape(groupDn) + `'
$grp = [ADSI]"LDAP://$grpDn"
` + action + `
`
	out, err := psExec(ctx, script, PSMutationTimeout)
	if err != nil {
		return fmt.Errorf("adSetGroupMembership failed: %w", err)
	}
	switch strings.TrimSpace(out) {
	case "ok":
		logLine("info", "AD group membership changed", map[string]any{"sam": sam, "add": add})
	case "noop":
		logLine("info", "AD group membership already in desired state", map[string]any{"sam": sam, "add": add})
	default:
		logLine("warn", "AD group membership: unexpected result", map[string]any{"sam": sam, "out": strings.TrimSpace(out)})
	}
	return nil
}

// genPassword returns a 20-char cryptographically-random password that always satisfies
// default AD complexity (one lower, one upper, one digit, one symbol). Ambiguous glyphs
// (0/O/1/l/I) are excluded so it's transcribable. crypto/rand only — never math/rand.
func genPassword() (string, error) {
	const (
		lower = "abcdefghijkmnpqrstuvwxyz"
		upper = "ABCDEFGHJKLMNPQRSTUVWXYZ"
		digit = "23456789"
		sym   = "!@#$%^&*-_=+"
		size  = 20
	)
	sets := []string{lower, upper, digit, sym}
	all := lower + upper + digit + sym
	pick := func(set string) (byte, error) {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(set))))
		if err != nil {
			return 0, err
		}
		return set[n.Int64()], nil
	}
	out := make([]byte, 0, size)
	for _, s := range sets { // one guaranteed char per category
		c, err := pick(s)
		if err != nil {
			return "", err
		}
		out = append(out, c)
	}
	for len(out) < size {
		c, err := pick(all)
		if err != nil {
			return "", err
		}
		out = append(out, c)
	}
	// Fisher–Yates shuffle so the guaranteed chars aren't always the first four.
	for i := len(out) - 1; i > 0; i-- {
		j, err := rand.Int(rand.Reader, big.NewInt(int64(i+1)))
		if err != nil {
			return "", err
		}
		jj := int(j.Int64())
		out[i], out[jj] = out[jj], out[i]
	}
	return string(out), nil
}
