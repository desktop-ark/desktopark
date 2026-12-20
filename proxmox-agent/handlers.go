package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
)

// ──────────────────────────── HTTP layer ────────────────────────────
//
// Auth + the Phase-1 direct API: health, list, clone, delete, power. This surface is the
// MANUAL test path (curl / a script) that proves clone+delete against a real Proxmox host
// before the control-plane job queue is wired (Phase 2), mirroring how the Hyper-V agent
// was bootstrapped. Client-facing errors are ALWAYS generic; detail is logged server-side.

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// fail logs the real error and returns a generic message to the client (no info leak).
func fail(w http.ResponseWriter, status int, clientMsg string, err error) {
	logLine("error", clientMsg, map[string]any{"detail": fmt.Sprintf("%v", err)})
	writeJSON(w, status, map[string]string{"error": clientMsg})
}

// requireAuth checks X-Api-Key (constant-time). Health waives it ONLY on a loopback bind.
func (a *agent) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" && !a.healthAuthRequired {
			next(w, r)
			return
		}
		provided := r.Header.Get("X-Api-Key")
		if provided == "" || subtle.ConstantTimeCompare([]byte(provided), []byte(a.apiKey)) != 1 {
			logLine("warn", "unauthorized request", map[string]any{"path": r.URL.Path, "remote": r.RemoteAddr})
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unauthorized"})
			return
		}
		next(w, r)
	}
}

func (a *agent) handleHealth(w http.ResponseWriter, r *http.Request) {
	ver, err := a.px.version(r.Context())
	if err != nil {
		fail(w, http.StatusBadGateway, "Proxmox unreachable", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "proxmoxVersion": ver, "node": a.defaultNode, "build": buildStamp})
}

func (a *agent) handleListVms(w http.ResponseWriter, r *http.Request) {
	vms, err := a.px.clusterVMs(r.Context())
	if err != nil {
		fail(w, http.StatusBadGateway, "List failed", err)
		return
	}
	// NO cap. A short inventory is indistinguishable from a smaller cluster, and every
	// consumer of this list reads it as "the VMs that exist" — so truncating it invents
	// deletions. The response is already bounded upstream by MaxResponseBytes on the
	// Proxmox read, which is the honest place to bound it: that fails LOUD.
	out := make([]VmInfo, 0, len(vms))
	for _, vm := range vms {
		if vm.Type != "qemu" {
			continue
		}
		out = append(out, vm.toVmInfo())
	}
	logLine("info", "listed vms", map[string]any{"count": len(out)})
	writeJSON(w, http.StatusOK, out)
}

func (a *agent) handleCreateDesktop(w http.ResponseWriter, r *http.Request) {
	var req CreateDesktopRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, MaxRequestBodyBytes))
	if err := dec.Decode(&req); err != nil {
		fail(w, http.StatusBadRequest, "Invalid request body", err)
		return
	}
	res, err := a.createDesktop(r.Context(), req)
	if err != nil {
		fail(w, http.StatusInternalServerError, "Create failed", err)
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (a *agent) handleDeleteVm(w http.ResponseWriter, r *http.Request) {
	vmid, err := strconv.Atoi(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusBadRequest, "Invalid vmid", err)
		return
	}
	if err := a.deleteVM(r.Context(), vmid); err != nil {
		fail(w, http.StatusInternalServerError, "Delete failed", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": vmid})
}

func (a *agent) handleStartVm(w http.ResponseWriter, r *http.Request) { a.power(w, r, "start") }
func (a *agent) handleStopVm(w http.ResponseWriter, r *http.Request)  { a.power(w, r, "stop") }

// ──────────────────────────── DEBUG endpoints (gated) ────────────────────────────
//
// Only registered when AGENT_DEBUG_ENDPOINTS=true. They run domain-affecting ops on demand, so
// they stay OFF in prod. Auth (X-Api-Key) still applies; the join uses the CONFIGURED join creds/
// domain (not arbitrary), so the worst these can do is rename + join a VM to the preset domain.

// debugEndpointsEnabled reports whether the gated debug routes should be exposed.
func debugEndpointsEnabled() bool {
	b, _ := strconv.ParseBool(os.Getenv("AGENT_DEBUG_ENDPOINTS"))
	return b
}

// handleGuestState is a read-only probe of a VM's live identity (name / domain / last boot) via
// QGA — the "did it work?" inspector you hit before and after a reboot.
func (a *agent) handleGuestState(w http.ResponseWriter, r *http.Request) {
	vmid, err := strconv.Atoi(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusBadRequest, "Invalid vmid", err)
		return
	}
	if err := validateVmid(vmid); err != nil {
		fail(w, http.StatusBadRequest, "Invalid vmid", err)
		return
	}
	vm, err := a.px.resolveNode(r.Context(), vmid)
	if err != nil {
		fail(w, http.StatusNotFound, "VM not found", err)
		return
	}
	gs, err := a.probeGuestState(r.Context(), vm.Node, vmid)
	if err != nil {
		fail(w, http.StatusBadGateway, "Guest probe failed", err)
		return
	}
	writeJSON(w, http.StatusOK, gs)
}

// handleSpecializeDebug runs rename + (optional) join against an EXISTING clone and returns the
// full step trace. Leaves the VM standing (no final reboot, no destroy) so it can be inspected.
// Slow (one reboot) — call with a generous client timeout. Query: name=<host> (required),
// join=false (rename only).
func (a *agent) handleSpecializeDebug(w http.ResponseWriter, r *http.Request) {
	vmid, err := strconv.Atoi(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusBadRequest, "Invalid vmid", err)
		return
	}
	if err := validateVmid(vmid); err != nil {
		fail(w, http.StatusBadRequest, "Invalid vmid", err)
		return
	}
	// Each op is independently toggleable so you can go bit by bit: rename-only (join=false),
	// join-only on an already-renamed box (rename=false), or both (default).
	doRename := r.URL.Query().Get("rename") != "false"
	doJoin := r.URL.Query().Get("join") != "false"
	if !doRename && !doJoin {
		fail(w, http.StatusBadRequest, "Nothing to do", fmt.Errorf("rename and join both disabled"))
		return
	}
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	if doRename { // name only matters for the rename op; join uses the box's current name
		if err := validateName(name); err != nil {
			fail(w, http.StatusBadRequest, "Invalid name", err)
			return
		}
	}
	jc, joinOK := loadJoinConfig()
	if doJoin && !joinOK {
		fail(w, http.StatusBadRequest, "Join config not set", fmt.Errorf("AGENT_JOIN_DOMAIN/USER/PASS incomplete"))
		return
	}
	vm, err := a.px.resolveNode(r.Context(), vmid)
	if err != nil {
		fail(w, http.StatusNotFound, "VM not found", err)
		return
	}
	steps := a.specializeDebug(r.Context(), vm.Node, vmid, name, jc, doRename, doJoin)
	writeJSON(w, http.StatusOK, map[string]any{
		"vmid":   vmid,
		"name":   name,
		"rename": doRename,
		"join":   doJoin,
		"steps":  steps,
		"note":   "no final reboot, VM NOT destroyed — inspect it, then reboot + GET guest-state to confirm the join stuck",
	})
}

// power runs a start/stop against a VMID, resolving its node first so the caller never
// needs to know where the VM lives.
func (a *agent) power(w http.ResponseWriter, r *http.Request, action string) {
	vmid, err := strconv.Atoi(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusBadRequest, "Invalid vmid", err)
		return
	}
	if err := validateVmid(vmid); err != nil {
		fail(w, http.StatusBadRequest, "Invalid vmid", err)
		return
	}
	vm, err := a.px.resolveNode(r.Context(), vmid)
	if err != nil {
		fail(w, http.StatusNotFound, "VM not found", err)
		return
	}
	if err := a.px.powerTask(r.Context(), vm.Node, vmid, action); err != nil {
		fail(w, http.StatusInternalServerError, "Power action failed", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"vmid": vmid, "action": action})
}

// powerTask POSTs a status/{action} and waits for the task. Lives here (not proxmox.go)
// because it's only used by the power handlers.
func (c *pxClient) powerTask(ctx context.Context, node string, vmid int, action string) error {
	path := fmt.Sprintf("/nodes/%s/qemu/%d/status/%s", url.PathEscape(node), vmid, action)
	var env struct {
		Data string `json:"data"`
	}
	if err := c.do(ctx, http.MethodPost, path, url.Values{}, &env); err != nil {
		return fmt.Errorf("%s request: %w", action, err)
	}
	return c.waitTask(ctx, node, env.Data)
}
