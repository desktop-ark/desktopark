package main

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"
)

// ──────────────────────────── Clone free-space guard ────────────────────────────
//
// The last line of defense against filling a datastore. Proxmox had NO floor at all:
// the control plane's VDI_STORAGE_FREE_FLOOR_GB is disabled (it gates on the MIN free
// across ALL storages, including per-node boot disks a clone never touches), and unlike
// the Hyper-V agent there was nothing host-side. A bulk scale-up could therefore run the
// clone target to 0% — the same class of failure that PausedCritical'd a Hyper-V CSV.
//
// This checks the clone's ACTUAL target storage — never an unrelated volume — against
// CloneMinFreeGB, so a full boot disk on some other node can't block provisioning.
//
// Failure policy, deliberate and asymmetric:
//   - free space READ and below the floor  → REFUSE the clone (hard stop on a real number)
//   - target storage cannot be RESOLVED    → log LOUD, proceed
//   - the status read FAILS                → log LOUD, proceed
//
// A guard that stops every clone because it couldn't read a number is an outage of its
// own. The hard stop only ever fires on ground truth; everything else is logged, never
// silent.

// diskKeyPrefixes are the config keys that can hold a VM's disk, in the order we trust
// them to name the BOOT disk (a clone lands its disks on one storage, so the first real
// disk is representative).
var diskKeyPrefixes = []string{"scsi", "virtio", "sata", "ide"}

// storageStatus is one storage's capacity AS SEEN FROM a node. Bytes, per the API.
type storageStatus struct {
	Total int64 `json:"total"`
	Used  int64 `json:"used"`
	Avail int64 `json:"avail"`
}

// storageFreeGB returns the free space on `storage` as seen from `node`.
func (c *pxClient) storageFreeGB(ctx context.Context, node, storage string) (float64, error) {
	var env struct {
		Data storageStatus `json:"data"`
	}
	path := fmt.Sprintf("/nodes/%s/storage/%s/status", url.PathEscape(node), url.PathEscape(storage))
	if err := c.do(ctx, http.MethodGet, path, nil, &env); err != nil {
		return 0, err
	}
	return float64(env.Data.Avail) / bytesPerGB, nil
}

// vmConfig reads a VM/template's config (the key→value map Proxmox stores in
// /etc/pve/qemu-server/<vmid>.conf). Values are mixed types, so it decodes to any.
func (c *pxClient) vmConfig(ctx context.Context, node string, vmid int) (map[string]any, error) {
	var env struct {
		Data map[string]any `json:"data"`
	}
	path := fmt.Sprintf("/nodes/%s/qemu/%d/config", url.PathEscape(node), vmid)
	if err := c.do(ctx, http.MethodGet, path, nil, &env); err != nil {
		return nil, err
	}
	return env.Data, nil
}

// storageFromDiskValue pulls the storage name out of a disk config value, e.g.
// "NFS01:100/base-100-disk-0.qcow2,size=32G" -> "NFS01". Returns "" for values that
// aren't a real disk (cdrom media, "none", or anything without a storage prefix).
func storageFromDiskValue(v string) string {
	if v == "" || v == "none" || strings.Contains(v, "media=cdrom") {
		return ""
	}
	name, _, found := strings.Cut(v, ":")
	if !found || name == "" {
		return ""
	}
	return name
}

// templateStorage infers the storage a linked clone of `templateID` will land on: the
// storage its first real disk lives on. Keys are visited in a STABLE order (prefix
// priority, then lexical) so the answer never depends on Go's map iteration order.
func (a *agent) templateStorage(ctx context.Context, node string, templateID int) (string, error) {
	cfg, err := a.px.vmConfig(ctx, node, templateID)
	if err != nil {
		return "", fmt.Errorf("read template config: %w", err)
	}
	keys := make([]string, 0, len(cfg))
	for k := range cfg {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, prefix := range diskKeyPrefixes {
		for _, k := range keys {
			if !strings.HasPrefix(k, prefix) {
				continue
			}
			s, ok := cfg[k].(string)
			if !ok {
				continue
			}
			if name := storageFromDiskValue(s); name != "" {
				return name, nil
			}
		}
	}
	return "", fmt.Errorf("template %d has no resolvable disk storage", templateID)
}

// guardCloneFreeSpace refuses a clone whose target storage is below CloneMinFreeGB.
// `vmNode` is where the clone ends up (that's the view of the storage that matters).
func (a *agent) guardCloneFreeSpace(ctx context.Context, req CreateDesktopRequest, srcNode, vmNode string) error {
	target := req.Storage
	if target == "" {
		// Not pinned by the caller → a linked clone inherits the template's storage.
		resolved, err := a.templateStorage(ctx, srcNode, req.TemplateId)
		if err != nil {
			logLine("error", "clone: free-space guard SKIPPED — could not resolve the target storage (proceeding; the guard must not be the thing that blocks provisioning)", map[string]any{
				"template": req.TemplateId, "srcNode": srcNode, "error": err.Error(),
			})
			return nil
		}
		target = resolved
	}

	freeGB, err := a.px.storageFreeGB(ctx, vmNode, target)
	if err != nil {
		logLine("error", "clone: free-space guard SKIPPED — could not read storage status (proceeding; a failed read must not stop every clone)", map[string]any{
			"storage": target, "node": vmNode, "error": err.Error(),
		})
		return nil
	}
	if freeGB < CloneMinFreeGB {
		logLine("error", "clone: REFUSED — target storage is below the free-space floor", map[string]any{
			"storage": target, "node": vmNode,
			"freeGB": fmt.Sprintf("%.1f", freeGB), "floorGB": CloneMinFreeGB,
		})
		return fmt.Errorf("storage %q on %s has %.1f GB free, below the %d GB clone floor", target, vmNode, freeGB, CloneMinFreeGB)
	}
	logLine("info", "clone: free-space guard passed", map[string]any{
		"storage": target, "node": vmNode, "freeGB": fmt.Sprintf("%.1f", freeGB), "floorGB": CloneMinFreeGB,
	})
	return nil
}
