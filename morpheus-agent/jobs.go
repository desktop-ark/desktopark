package main

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// ════════════════════════════════════════════════════════════════════════════
// jobs.go — the job executors: create_desktop, delete_desktop/delete_vm, start/stop,
// refresh_state. Every path ends in a job-result (done, or failed with a reason) — never a
// job left "running" — except when the agent itself is shutting down (the control plane's
// reclaim covers that).
//
// NOT implemented (basic version): domain join / in-guest specialization, restart, recycle,
// golden-image prep. Those job types are reported "unsupported", exactly like proxmox-agent.
// ════════════════════════════════════════════════════════════════════════════

func (wk *worker) execute(ctx context.Context, job *claimedJob) {
	switch job.JobType {
	case "create_desktop":
		wk.executeCreate(ctx, job)
	case "delete_desktop", "delete_vm":
		wk.executeDelete(ctx, job)
	case "start_vm":
		wk.executeVmAction(ctx, job, "start")
	case "stop_vm":
		wk.executeVmAction(ctx, job, "stop")
	case "force_stop_vm":
		// Hard power-off: PUT /api/instances/{id}/stop?force=true.
		wk.executeVmAction(ctx, job, "forcestop")
	case "refresh_state":
		wk.executeRefreshState(ctx, job)
	default:
		logLine("warn", "worker: unsupported job type", map[string]any{"job": job.JobID, "type": job.JobType})
		wk.report(ctx, job.JobID, false, "", "", fmt.Sprintf("unsupported job type %q", job.JobType))
	}
}

// shuttingDown: the agent is stopping — don't report or clean up; the job stays claimed and
// the control plane's visibility-timeout reclaim hands it out again.
func shuttingDown(ctx context.Context, job *claimedJob, step string) bool {
	if ctx.Err() == nil {
		return false
	}
	logLine("warn", "worker: agent shutting down mid-job — leaving it for the control plane to reclaim", map[string]any{"job": job.JobID, "step": step})
	return true
}

// ── create_desktop ──

func (wk *worker) executeCreate(ctx context.Context, job *claimedJob) {
	if job.Spec == nil {
		wk.report(ctx, job.JobID, false, "", "", "create_desktop job missing clone spec")
		return
	}
	spec := *job.Spec
	if err := spec.validate(); err != nil {
		logLine("error", "worker: invalid create spec", map[string]any{"job": job.JobID, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", "invalid spec: "+err.Error())
		return
	}

	// A same-named instance already existing means either a duplicate pool name or debris
	// from an earlier failed attempt. Fail loud — never provision a second VM with the name.
	existing, err := wk.c.findInstancesByName(ctx, spec.Name)
	if err != nil {
		if shuttingDown(ctx, job, "name check") {
			return
		}
		wk.report(ctx, job.JobID, false, "", "", fmt.Sprintf("could not check for an existing instance named %q: %s", spec.Name, err))
		return
	}
	if len(existing) > 0 {
		logLine("error", "worker: REFUSING provision — an instance with this name already exists", map[string]any{"job": job.JobID, "name": spec.Name, "existingId": existing[0].ID, "status": existing[0].Status})
		wk.report(ctx, job.JobID, false, "", "", fmt.Sprintf("refused: an instance named %q already exists (id %d, status %s) — remove it in Morpheus if it is left over from a failed attempt", spec.Name, existing[0].ID, existing[0].Status))
		return
	}

	logLine("info", "worker: provisioning desktop", map[string]any{"job": job.JobID, "name": spec.Name, "image": int64(spec.ImageID), "plan": int64(spec.PlanID), "zone": int64(spec.ZoneID)})
	id, err := wk.c.provisionInstance(ctx, spec)
	if err != nil {
		if shuttingDown(ctx, job, "provision") {
			return
		}
		logLine("error", "worker: provision request failed", map[string]any{"job": job.JobID, "name": spec.Name, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", "provision: "+err.Error())
		return
	}
	logLine("info", "worker: provision accepted — waiting for running", map[string]any{"job": job.JobID, "id": id, "name": spec.Name})

	inst, err := wk.waitRunning(ctx, id)
	if err != nil {
		if shuttingDown(ctx, job, "wait for running") {
			return
		}
		// The instance exists but never came up. A retry re-provisions under the SAME name,
		// so leaving it would block every retry at the name check. Remove what we created.
		logLine("error", "worker: provision did not reach running — removing the failed instance so a retry can proceed", map[string]any{"job": job.JobID, "id": id, "error": err.Error()})
		wk.cleanupFailedCreate(ctx, id, spec.Name)
		wk.report(ctx, job.JobID, false, "", "", "provision: "+err.Error())
		return
	}
	logLine("info", "worker: desktop provisioned", map[string]any{"job": job.JobID, "id": id, "status": inst.Status, "ip": inst.primaryIP()})
	wk.report(ctx, job.JobID, true, strconv.FormatInt(id, 10), inst.primaryIP(), "")
}

// waitRunning polls a new instance until it is running (done), failed (error) or the
// CreateReadyTimeout passes. A transient read error is logged and the wait continues —
// one blip must not fail a long provision.
func (wk *worker) waitRunning(ctx context.Context, id int64) (vmeInstance, error) {
	var last vmeInstance
	err := pollUntil(ctx, CreateReadyTimeout, func() (bool, error) {
		inst, err := wk.c.getInstance(ctx, id)
		if errors.Is(err, errInstanceNotFound) {
			return false, fmt.Errorf("instance %d disappeared while provisioning", id)
		}
		if err != nil {
			logLine("warn", "worker: instance read failed while waiting (will retry)", map[string]any{"id": id, "error": err.Error()})
			return false, nil
		}
		last = inst
		if isFailedStatus(inst.Status) {
			return false, fmt.Errorf("instance %d ended in status %q", id, inst.Status)
		}
		return isRunningStatus(inst.Status), nil
	})
	if errors.Is(err, errPollTimeout) {
		return last, fmt.Errorf("instance %d not running after %s (last status %q)", id, CreateReadyTimeout, last.Status)
	}
	return last, err
}

// cleanupFailedCreate removes an instance THIS job created and that never came up. Still
// name-checked: we only delete it if it carries the name we gave it. Best-effort — a failed
// cleanup is logged LOUD with the id so a person can remove it.
func (wk *worker) cleanupFailedCreate(ctx context.Context, id int64, name string) {
	inst, err := wk.c.getInstance(ctx, id)
	if errors.Is(err, errInstanceNotFound) {
		return
	}
	if err != nil || !strings.EqualFold(strings.TrimSpace(inst.Name), name) {
		logLine("error", "worker: cleanup skipped — could not confirm the failed instance is ours; remove it in Morpheus", map[string]any{"id": id, "expected": name, "actual": inst.Name})
		return
	}
	if err := wk.c.deleteInstance(ctx, id); err != nil && !isNotFound(err) {
		logLine("error", "worker: cleanup of the failed instance FAILED — it is orphaned, remove it in Morpheus", map[string]any{"id": id, "name": name, "error": err.Error()})
		return
	}
	logLine("info", "worker: failed instance removal requested", map[string]any{"id": id, "name": name})
}

// ── delete_desktop / delete_vm ──

func (wk *worker) executeDelete(ctx context.Context, job *claimedJob) {
	id, ok := wk.jobInstanceID(ctx, job)
	if !ok {
		return
	}
	// LAST GATE before an irreversible destroy: the instance's live name must match the name
	// the control plane expects for this id. Fails CLOSED: any doubt, delete nothing.
	if !wk.verifyInstanceName(ctx, job, id) {
		return
	}
	logLine("info", "worker: deleting desktop", map[string]any{"job": job.JobID, "id": id})
	if err := wk.c.deleteInstance(ctx, id); err != nil {
		if isNotFound(err) {
			wk.report(ctx, job.JobID, true, *job.VmID, "", "") // removed between the check and the call
			return
		}
		if shuttingDown(ctx, job, "delete") {
			return
		}
		logLine("error", "worker: delete failed", map[string]any{"job": job.JobID, "id": id, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	// Removal is asynchronous: report done only once the instance is actually gone, and fail
	// (not hang) if it isn't gone within DeleteGoneTimeout.
	var lastStatus string
	err := pollUntil(ctx, DeleteGoneTimeout, func() (bool, error) {
		inst, err := wk.c.getInstance(ctx, id)
		if errors.Is(err, errInstanceNotFound) {
			return true, nil
		}
		if err != nil {
			logLine("warn", "worker: instance read failed while waiting for removal (will retry)", map[string]any{"id": id, "error": err.Error()})
			return false, nil
		}
		lastStatus = inst.Status
		if isFailedStatus(inst.Status) {
			return false, fmt.Errorf("removal of instance %d ended in status %q", id, inst.Status)
		}
		return false, nil
	})
	if err != nil {
		if shuttingDown(ctx, job, "wait for removal") {
			return
		}
		msg := err.Error()
		if errors.Is(err, errPollTimeout) {
			msg = fmt.Sprintf("delete accepted but instance %d is still present after %s (status %q)", id, DeleteGoneTimeout, lastStatus)
		}
		logLine("error", "worker: delete did not complete", map[string]any{"job": job.JobID, "id": id, "error": msg})
		wk.report(ctx, job.JobID, false, "", "", msg)
		return
	}
	logLine("info", "worker: desktop deleted", map[string]any{"job": job.JobID, "id": id})
	wk.report(ctx, job.JobID, true, *job.VmID, "", "")
}

// verifyInstanceName confirms the instance at `id` still carries the name the job expects,
// reporting the job (and returning false) otherwise. Mirrors proxmox-agent verifyVmName:
//   - no expected name → refuse (an unverifiable destroy is exactly what this stops)
//   - instance already gone → SUCCESS (delete is idempotent)
//   - unreadable → refuse; name differs → refuse loud
func (wk *worker) verifyInstanceName(ctx context.Context, job *claimedJob, id int64) bool {
	if job.VmName == nil || strings.TrimSpace(*job.VmName) == "" {
		logLine("error", "worker: REFUSING destroy — job carries no expected vmName to verify against", map[string]any{"job": job.JobID, "id": id})
		wk.report(ctx, job.JobID, false, "", "", "refused: destroy job carries no expected vmName (cannot verify the target)")
		return false
	}
	expected := strings.TrimSpace(*job.VmName)
	inst, err := wk.c.getInstance(ctx, id)
	if errors.Is(err, errInstanceNotFound) {
		logLine("info", "worker: destroy target already absent — nothing to delete", map[string]any{"job": job.JobID, "id": id, "expected": expected})
		wk.report(ctx, job.JobID, true, *job.VmID, "", "")
		return false
	}
	if err != nil {
		if shuttingDown(ctx, job, "verify name") {
			return false
		}
		logLine("error", "worker: REFUSING destroy — could not read the instance's current name", map[string]any{"job": job.JobID, "id": id, "expected": expected, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", "refused: could not verify the target instance's name: "+err.Error())
		return false
	}
	if !strings.EqualFold(strings.TrimSpace(inst.Name), expected) {
		logLine("error", "worker: REFUSING destroy — instance id belongs to a DIFFERENT VM than the control plane expects (stale vm_id)", map[string]any{"job": job.JobID, "id": id, "expected": expected, "actual": inst.Name})
		wk.report(ctx, job.JobID, false, "", "", fmt.Sprintf("refused: instance %d is named %q, expected %q — stale vm_id, refusing to destroy an unrelated VM", id, inst.Name, expected))
		return false
	}
	return true
}

// ── start_vm / stop_vm / force_stop_vm ──

func (wk *worker) executeVmAction(ctx context.Context, job *claimedJob, action string) {
	id, ok := wk.jobInstanceID(ctx, job)
	if !ok {
		return
	}
	inst, err := wk.c.getInstance(ctx, id)
	if errors.Is(err, errInstanceNotFound) {
		wk.report(ctx, job.JobID, false, "", "", "vm not found")
		return
	}
	if err != nil {
		if shuttingDown(ctx, job, "read before "+action) {
			return
		}
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	// Same stale-id hazard as the destroy path. A power action is reversible, so this only
	// refuses when the control plane TOLD us a name and it disagrees.
	if job.VmName != nil && strings.TrimSpace(*job.VmName) != "" {
		if expected := strings.TrimSpace(*job.VmName); !strings.EqualFold(strings.TrimSpace(inst.Name), expected) {
			logLine("error", "worker: REFUSING power action — instance id belongs to a DIFFERENT VM than the control plane expects (stale vm_id)", map[string]any{"job": job.JobID, "id": id, "action": action, "expected": expected, "actual": inst.Name})
			wk.report(ctx, job.JobID, false, "", "", fmt.Sprintf("refused: instance %d is named %q, expected %q — stale vm_id, refusing to act on an unrelated VM", id, inst.Name, expected))
			return
		}
	}
	reached := isRunningStatus
	if action == "stop" || action == "forcestop" {
		reached = isStoppedStatus
	}
	if reached(inst.Status) {
		logLine("info", "worker: instance already in the requested power state", map[string]any{"job": job.JobID, "id": id, "action": action, "status": inst.Status})
		wk.report(ctx, job.JobID, true, *job.VmID, inst.primaryIP(), "")
		return
	}
	logLine("info", "worker: vm power action", map[string]any{"job": job.JobID, "id": id, "action": action})
	if err := wk.c.instanceAction(ctx, id, action); err != nil {
		if shuttingDown(ctx, job, action) {
			return
		}
		logLine("error", "worker: vm action failed", map[string]any{"job": job.JobID, "id": id, "action": action, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	var last vmeInstance
	err = pollUntil(ctx, PowerStateTimeout, func() (bool, error) {
		cur, err := wk.c.getInstance(ctx, id)
		if errors.Is(err, errInstanceNotFound) {
			return false, fmt.Errorf("instance %d disappeared during %s", id, action)
		}
		if err != nil {
			logLine("warn", "worker: instance read failed while waiting for power state (will retry)", map[string]any{"id": id, "error": err.Error()})
			return false, nil
		}
		last = cur
		return reached(cur.Status), nil
	})
	if err != nil {
		if shuttingDown(ctx, job, "wait for "+action) {
			return
		}
		msg := err.Error()
		if errors.Is(err, errPollTimeout) {
			msg = fmt.Sprintf("%s accepted but instance %d is %q after %s", action, id, last.Status, PowerStateTimeout)
		}
		logLine("error", "worker: power action did not complete", map[string]any{"job": job.JobID, "id": id, "action": action, "error": msg})
		wk.report(ctx, job.JobID, false, "", "", msg)
		return
	}
	logLine("info", "worker: power action done", map[string]any{"job": job.JobID, "id": id, "action": action, "status": last.Status})
	wk.report(ctx, job.JobID, true, *job.VmID, last.primaryIP(), "")
}

// ── refresh_state ──

// executeRefreshState reports the CURRENT state of the instances a job just touched so the
// control plane patches them into the live snapshot in seconds. ONE list read (see
// gatherVmStates); an id no longer present is omitted → the control plane drops it.
func (wk *worker) executeRefreshState(ctx context.Context, job *claimedJob) {
	ids := make([]string, 0, len(job.VmIDs))
	for _, raw := range job.VmIDs {
		if id, err := parseInstanceID(raw); err == nil {
			ids = append(ids, strconv.FormatInt(id, 10))
		}
	}
	if len(ids) == 0 {
		wk.report(ctx, job.JobID, false, "", "", "refresh_state job missing valid vmIds")
		return
	}
	vms, err := wk.c.gatherVmStates(ctx, ids)
	if err != nil {
		if shuttingDown(ctx, job, "refresh") {
			return
		}
		logLine("warn", "worker: refresh_state gather failed", map[string]any{"job": job.JobID, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	logLine("info", "worker: refresh_state reported", map[string]any{"job": job.JobID, "requested": len(ids), "found": len(vms)})
	wk.reportRefresh(ctx, job.JobID, vms)
}

// jobInstanceID parses the instance id a delete/power job targets, reporting the job failed
// (ok=false) on a missing/bad id so it never spins as 'running'.
func (wk *worker) jobInstanceID(ctx context.Context, job *claimedJob) (int64, bool) {
	if job.VmID == nil || strings.TrimSpace(*job.VmID) == "" {
		wk.report(ctx, job.JobID, false, "", "", job.JobType+" job missing vmId")
		return 0, false
	}
	id, err := parseInstanceID(*job.VmID)
	if err != nil {
		wk.report(ctx, job.JobID, false, "", "", job.JobType+": "+err.Error())
		return 0, false
	}
	return id, true
}
