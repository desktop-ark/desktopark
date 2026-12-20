package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
)

// ──────────────────────────── Delete (deprovision desktop) ────────────────────────────
//
// Destroys a pooled VDI clone. NOTE on the project's "soft-delete only" rule: that rule
// governs USER DATA (DB rows, blobs) which must stay recoverable. A pooled VDI desktop is
// a DISPOSABLE clone off a golden template — deprovisioning it IS the intended lifecycle,
// exactly as the Hyper-V agent hard-deletes its clones. The recoverable record lives in
// the control-plane DB (soft-deleted there); the VM clone itself is genuinely destroyed.
//
// Guard rails: we resolve the VM first (must exist) and REFUSE to destroy a template, so
// this path can never nuke a golden image. (A per-pool/tag allowlist is a Phase-2 hardening
// so the agent can only destroy VMs it owns — noted, not yet enforced.)

func (a *agent) deleteVM(ctx context.Context, vmid int) error {
	if err := validateVmid(vmid); err != nil {
		return err
	}

	vm, err := a.px.resolveNode(ctx, vmid)
	if err != nil {
		// Idempotent delete: if the VM is already absent from the cluster, the desired end
		// state is ALREADY reached, so report success. Without this the desktop stays stuck
		// 'errored' with a purge button that just re-attempts destroying a VM that no longer
		// exists; success lets the control plane soft-delete the row (nothing left on server).
		if errors.Is(err, errVMNotFound) {
			logLine("info", "delete: vm already absent — treating as done (idempotent)", map[string]any{"vmid": vmid})
			return nil
		}
		return fmt.Errorf("resolve vm: %w", err)
	}
	if vm.Template == 1 {
		return fmt.Errorf("refusing to destroy vmid %d: it is a template", vmid)
	}
	node := vm.Node

	logLine("info", "delete: starting", map[string]any{"vmid": vmid, "node": node, "status": vm.Status})

	// Destroy requires the VM stopped. Hard stop (it's a disposable clone; a graceful
	// guest shutdown would just add latency and can hang).
	if vm.Status == "running" {
		stopPath := fmt.Sprintf("/nodes/%s/qemu/%d/status/stop", url.PathEscape(node), vmid)
		var stopEnv struct {
			Data string `json:"data"`
		}
		if err := a.px.do(ctx, http.MethodPost, stopPath, url.Values{}, &stopEnv); err != nil {
			return fmt.Errorf("stop request: %w", err)
		}
		if err := a.px.waitTask(ctx, node, stopEnv.Data); err != nil {
			return fmt.Errorf("stop task: %w", err)
		}
		logLine("info", "delete: stopped", map[string]any{"vmid": vmid})
	}

	// purge=1               → also remove from backup jobs, HA, and replication.
	// destroy-unreferenced-disks=1 → clean up disks not listed in the VM config.
	destroyPath := fmt.Sprintf("/nodes/%s/qemu/%d?purge=1&destroy-unreferenced-disks=1", url.PathEscape(node), vmid)
	var delEnv struct {
		Data string `json:"data"`
	}
	if err := a.px.do(ctx, http.MethodDelete, destroyPath, nil, &delEnv); err != nil {
		return fmt.Errorf("destroy request: %w", err)
	}
	if err := a.px.waitTask(ctx, node, delEnv.Data); err != nil {
		return fmt.Errorf("destroy task: %w", err)
	}
	logLine("info", "delete: destroyed", map[string]any{"vmid": vmid})
	return nil
}
