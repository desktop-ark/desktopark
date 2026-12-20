package main

import (
	"context"
	"fmt"
	"math/rand"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ──────────────────────────── Clone (create desktop) ────────────────────────────
//
// The Proxmox analogue of the Hyper-V differencing clone. A linked clone off a TEMPLATE
// is the pooled-VDI default (thin + near-instant); Full=true does a full disk copy.
// Steps: resolve source node + a free VMID → POST clone → wait for the clone task →
// (optional) apply cloud-init → (optional) start. Every step fails LOUD.

// cloneInitMu serializes VMID allocation + clone START so parallel clones get DISTINCT ids.
// /cluster/nextid is ADVISORY: without this, N concurrent clones would all grab the SAME
// lowest-free id and all but one die with "config file already exists". We hold this across
// the FAST init only (nextid → POST → wait for the id to register), then release BEFORE the
// SLOW disk copy — so ids never collide, yet the copies still run fully in parallel.
var cloneInitMu sync.Mutex

func (a *agent) createDesktop(ctx context.Context, req CreateDesktopRequest) (CreateDesktopResult, error) {
	if err := validateVmid(req.TemplateId); err != nil {
		return CreateDesktopResult{}, fmt.Errorf("templateId: %w", err)
	}
	if err := validateName(req.Name); err != nil {
		return CreateDesktopResult{}, err
	}
	if req.NewId != 0 {
		if err := validateVmid(req.NewId); err != nil {
			return CreateDesktopResult{}, fmt.Errorf("newId: %w", err)
		}
	}

	srcNode := req.Node
	if srcNode == "" {
		srcNode = a.defaultNode
	}

	// Multi-host distribution: if the caller didn't pin a target, place the clone on the
	// least-busy eligible node. Safe because the template rides SHARED storage (NFS01), so a
	// linked clone runs on any node — `target` just assigns which one. Best-effort: on any
	// doubt it returns "" and the clone stays on the source node.
	if req.TargetNode == "" {
		if picked := a.pickTargetNode(ctx); picked != "" && picked != srcNode {
			req.TargetNode = picked
			logLine("info", "placement: distributing clone to least-busy node", map[string]any{"target": picked, "src": srcNode})
		}
	}

	// The node the CLONED VM ends up on (targetNode if moving, else the source node) —
	// that's where cloud-init/start run and where the VM is reachable.
	vmNode := srcNode
	if req.TargetNode != "" {
		vmNode = req.TargetNode
	}

	// Last-ditch storage floor on the clone's ACTUAL target storage. Fails the job
	// loudly rather than letting a bulk scale-up run the datastore to 0%.
	if err := a.guardCloneFreeSpace(ctx, req, srcNode, vmNode); err != nil {
		return CreateDesktopResult{}, err
	}

	newID, err := a.allocateAndClone(ctx, req, srcNode)
	if err != nil {
		return CreateDesktopResult{}, err
	}
	logLine("info", "clone: disk ready", map[string]any{"newId": newID, "vmNode": vmNode})

	// Apply the pool's sizing (CPU/RAM). A linked clone inherits the TEMPLATE's hardware, so
	// without this the pool's "4 vCPU" is ignored. sockets=1 makes cores map 1:1 to the pool's
	// vCPU count (else template sockets multiply it). Synchronous config call (no task wait).
	if req.Cores > 0 || req.MemoryMB > 0 {
		cfg := url.Values{}
		if req.Cores > 0 {
			cfg.Set("sockets", "1")
			cfg.Set("cores", strconv.Itoa(req.Cores))
		}
		if req.MemoryMB > 0 {
			cfg.Set("memory", strconv.Itoa(req.MemoryMB))
		}
		cfgPath := fmt.Sprintf("/nodes/%s/qemu/%d/config", url.PathEscape(vmNode), newID)
		if err := a.px.do(ctx, http.MethodPost, cfgPath, cfg, nil); err != nil {
			return CreateDesktopResult{}, fmt.Errorf("apply sizing: %w", err)
		}
		logLine("info", "clone: sizing applied", map[string]any{"newId": newID, "cores": req.Cores, "memoryMB": req.MemoryMB})
	}

	// Optional cloud-init personalization (declarative — no offline mount). config is a
	// synchronous call (no UPID), so no task wait.
	if req.CiUser != "" || req.IpConfig0 != "" {
		cfg := url.Values{}
		if req.CiUser != "" {
			cfg.Set("ciuser", req.CiUser)
		}
		if req.IpConfig0 != "" {
			cfg.Set("ipconfig0", req.IpConfig0)
		}
		cfgPath := fmt.Sprintf("/nodes/%s/qemu/%d/config", url.PathEscape(vmNode), newID)
		if err := a.px.do(ctx, http.MethodPost, cfgPath, cfg, nil); err != nil {
			return CreateDesktopResult{}, fmt.Errorf("apply cloud-init: %w", err)
		}
		logLine("info", "clone: cloud-init applied", map[string]any{"newId": newID})
	}

	started := false
	if req.Start {
		startPath := fmt.Sprintf("/nodes/%s/qemu/%d/status/start", url.PathEscape(vmNode), newID)
		var startEnv struct {
			Data string `json:"data"`
		}
		if err := a.px.do(ctx, http.MethodPost, startPath, url.Values{}, &startEnv); err != nil {
			return CreateDesktopResult{}, fmt.Errorf("start request: %w", err)
		}
		if err := a.px.waitTask(ctx, vmNode, startEnv.Data); err != nil {
			return CreateDesktopResult{}, fmt.Errorf("start task: %w", err)
		}
		started = true
		logLine("info", "clone: started", map[string]any{"newId": newID})
	}

	return CreateDesktopResult{Id: newID, Name: req.Name, Node: vmNode, Started: started}, nil
}

// allocateAndClone picks a VMID and runs the clone to disk-ready, returning the final VMID.
//
// Concurrency: for an auto-allocated id it SERIALIZES the id-pick + clone START under
// cloneInitMu and holds the lock until the id REGISTERS in the cluster (nextid advances past
// it), so the next parallel clone gets a fresh id — no collisions. The slow disk copy
// (waitTask) runs OUTSIDE the lock, so clones still copy concurrently. isVmidTakenErr retry
// remains only as a thin BACKSTOP for an out-of-band id grab (another agent / a human), which
// serialization can't see. A caller-PINNED NewId skips allocation entirely (single attempt).
func (a *agent) allocateAndClone(ctx context.Context, req CreateDesktopRequest, srcNode string) (int, error) {
	if req.NewId != 0 {
		if err := a.cloneOnce(ctx, req, srcNode, req.NewId); err != nil {
			return 0, err
		}
		return req.NewId, nil
	}

	var lastErr error
	for attempt := 0; attempt < CloneVmidRetryAttempts; attempt++ {
		// --- serialized init: nextid → POST → hold until the id registers ---
		cloneInitMu.Lock()
		newID, err := a.px.nextID(ctx)
		if err != nil {
			cloneInitMu.Unlock()
			return 0, fmt.Errorf("allocate vmid: %w", err)
		}
		upid, startErr := a.startClone(ctx, req, srcNode, newID)
		if startErr == nil {
			// Block the NEXT allocation until nextid no longer returns newID (its config now
			// exists in the cluster-shared /etc/pve). This is the deterministic version of
			// "space the clones out" — we wait for the exact event, not a guessed sleep.
			a.waitVmidRegistered(ctx, newID)
		}
		cloneInitMu.Unlock()

		// --- slow disk copy runs OUTSIDE the lock (parallel across clones) ---
		err = startErr
		if err == nil {
			if wErr := a.px.waitTask(ctx, srcNode, upid); wErr != nil {
				err = fmt.Errorf("clone task: %w", wErr)
			}
		}
		if err == nil {
			return newID, nil
		}

		lastErr = err
		if isVmidTakenErr(err) && attempt < CloneVmidRetryAttempts-1 {
			logLine("warn", "clone: vmid collision — retrying with a fresh id (rare with serialized alloc; self-heals)", map[string]any{"vmid": newID, "attempt": attempt + 1})
			select {
			case <-ctx.Done():
				return 0, ctx.Err()
			case <-time.After(time.Duration(CloneRetryBackoffBaseMs+rand.Intn(CloneRetryBackoffJitterMs)) * time.Millisecond):
			}
			continue
		}
		return 0, err
	}
	return 0, lastErr
}

// startClone POSTs the clone (does NOT wait for the disk copy) and returns the task UPID.
func (a *agent) startClone(ctx context.Context, req CreateDesktopRequest, srcNode string, newID int) (string, error) {
	form := url.Values{}
	form.Set("newid", strconv.Itoa(newID))
	form.Set("name", req.Name)
	if req.Full {
		form.Set("full", "1")
	} else {
		form.Set("full", "0") // linked clone — requires the source to be a template
	}
	if req.TargetNode != "" {
		form.Set("target", req.TargetNode)
	}
	if req.Storage != "" {
		form.Set("storage", req.Storage)
	}
	if req.Pool != "" {
		form.Set("pool", req.Pool)
	}

	logLine("info", "clone: starting", map[string]any{
		"template": req.TemplateId, "newId": newID, "name": req.Name,
		"srcNode": srcNode, "full": req.Full,
	})

	// The clone TASK runs on the source node (where the template lives).
	clonePath := fmt.Sprintf("/nodes/%s/qemu/%d/clone", url.PathEscape(srcNode), req.TemplateId)
	var env struct {
		Data string `json:"data"` // UPID
	}
	if err := a.px.do(ctx, http.MethodPost, clonePath, form, &env); err != nil {
		return "", fmt.Errorf("clone request: %w", err)
	}
	return env.Data, nil
}

// cloneOnce issues ONE clone POST for a specific (caller-pinned) VMID and waits for the node
// task. Used only when NewId is supplied — auto-allocation uses the serialized path above.
func (a *agent) cloneOnce(ctx context.Context, req CreateDesktopRequest, srcNode string, newID int) error {
	upid, err := a.startClone(ctx, req, srcNode, newID)
	if err != nil {
		return err
	}
	if err := a.px.waitTask(ctx, srcNode, upid); err != nil {
		return fmt.Errorf("clone task: %w", err)
	}
	return nil
}

// waitVmidRegistered blocks until /cluster/nextid stops returning `id` — i.e., the clone task
// has created id's config in the cluster-shared /etc/pve, so the NEXT allocation sees a fresh
// id. Bounded: on timeout it returns anyway (a still-unregistered id is covered by the retry
// backstop), and a clone that fails fast can't hold the alloc lock longer than this ceiling.
func (a *agent) waitVmidRegistered(ctx context.Context, id int) {
	deadline := time.Now().Add(time.Duration(CloneRegisterTimeoutSecs) * time.Second)
	for {
		next, err := a.px.nextID(ctx)
		if err != nil || next != id {
			return // advanced past our id (registered) — or can't tell → release
		}
		if time.Now().After(deadline) {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Duration(CloneRegisterPollMs) * time.Millisecond):
		}
	}
}

// isVmidTakenErr reports whether a clone error is the "target VMID already exists" race
// (Proxmox: "unable to create VM <id>: config file already exists") — the signal to
// re-allocate a fresh id and retry rather than fail the whole create.
func isVmidTakenErr(err error) bool {
	if err == nil {
		return false
	}
	return strings.Contains(strings.ToLower(err.Error()), "already exists")
}
