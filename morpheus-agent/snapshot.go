package main

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
)

// ════════════════════════════════════════════════════════════════════════════
// snapshot.go — the inventory/health snapshot shipped on reconcile check-ins. Same wire
// contract as proxmox-agent/snapshot.go (hostSnapshot → nodes[]/vms[]/volumes[]) so the
// control plane ingests it at /api/internal/vdi/checkin unchanged. Field names + json tags
// MUST match exactly or /web silently drops fields.
//
// Three GETs per snapshot (instances, hypervisor hosts, datastores) — one per resource, no
// per-VM loop. The instance list is the control plane's ground truth, so it is read whole
// or not at all (listInstances fails loud past SnapshotMaxInstances); hosts and datastores
// are health only and best-effort.
// ════════════════════════════════════════════════════════════════════════════

type hostSnapshot struct {
	Hostname    string       `json:"hostname"`
	CpuPercent  float64      `json:"cpuPercent"`
	TotalMemMB  int64        `json:"totalMemMB"`
	FreeMemMB   int64        `json:"freeMemMB"`
	TotalDiskGB int64        `json:"totalDiskGB"`
	FreeDiskGB  int64        `json:"freeDiskGB"`
	Nodes       []nodeInfo   `json:"nodes"`
	Vms         []snapshotVm `json:"vms"`
	Volumes     []volumeInfo `json:"volumes"`
	// VmsComplete is the agent's positive assertion that vms covers every instance the
	// account can see, whatever state the hosts are in: the instance list is ONE read that
	// either came back whole or failed (see web/lib/providers/hyperv/snapshot.ts).
	VmsComplete bool `json:"vmsComplete,omitempty"`
}

type nodeInfo struct {
	Name        string   `json:"name"`
	State       string   `json:"state"` // Up | Down (from the host's powerState)
	CpuPercent  *float64 `json:"cpuPercent"`
	TotalMemMB  *int64   `json:"totalMemMB"`
	FreeMemMB   *int64   `json:"freeMemMB"`
	TotalDiskGB *int64   `json:"totalDiskGB"`
	FreeDiskGB  *int64   `json:"freeDiskGB"`
}

type snapshotVm struct {
	VmId           string  `json:"vmId"` // Morpheus instance id, as a string
	Name           string  `json:"name"`
	State          string  `json:"state"` // Running | Off | Paused | raw VME status otherwise
	Node           string  `json:"node"`  // "" — the instance API doesn't name the host
	IpAddress      *string `json:"ipAddress"`
	MemStartupMB   int64   `json:"memStartupMB"`
	ProcessorCount int     `json:"processorCount"`
	Generation     int     `json:"generation"` // N/A on VME → 0
	Version        string  `json:"version"`    // N/A on VME → ""
	CreationTime   *string `json:"creationTime"`
	Os             *string `json:"os"`
}

type volumeInfo struct {
	Name    string  `json:"name"`
	Path    string  `json:"path"`
	FreeGB  float64 `json:"freeGB"`
	SizeGB  float64 `json:"sizeGB"`
	PctFree float64 `json:"pctFree"`
}

const (
	bytesPerMB = 1024 * 1024
	bytesPerGB = 1024 * 1024 * 1024
)

// vmeServer decodes ONLY health fields. Servers also carry credentials (sshPassword, apiKey)
// that are deliberately never decoded.
// The `stats` object (maxMemory/usedMemory/maxStorage/usedStorage/cpuUsage) and
// powerState ("on"/"off") match the Morpheus servers API docs; vmHypervisor=true is the
// documented way to list only hypervisor hosts. When stats are absent the node's metrics
// are simply left null.
type vmeServer struct {
	ID         int64  `json:"id"`
	Name       string `json:"name"`
	PowerState string `json:"powerState"` // on | off | unknown
	MaxMemory  int64  `json:"maxMemory"`
	MaxStorage int64  `json:"maxStorage"`
	Stats      *struct {
		CpuUsage    *float64 `json:"cpuUsage"` // percent
		MaxMemory   int64    `json:"maxMemory"`
		UsedMemory  int64    `json:"usedMemory"`
		MaxStorage  int64    `json:"maxStorage"`
		UsedStorage int64    `json:"usedStorage"`
	} `json:"stats"`
}

// The Morpheus Datastore model has storageSize and freeSpace (bytes), but the documented
// list example only shows freeSpace — VERIFY storageSize on a live appliance. A datastore
// without a size is skipped rather than reported as "0 GB free" (which would pause pools).
type vmeDatastore struct {
	ID          int64  `json:"id"`
	Name        string `json:"name"`
	FreeSpace   int64  `json:"freeSpace"`
	StorageSize int64  `json:"storageSize"`
	Active      bool   `json:"active"`
	Zone        idName `json:"zone"`
}

func (c *vmeClient) listHosts(ctx context.Context) ([]vmeServer, error) {
	var r struct {
		Servers []vmeServer `json:"servers"`
		Meta    listMeta    `json:"meta"`
	}
	q := url.Values{"max": {strconv.Itoa(SnapshotMaxHosts)}, "vmHypervisor": {"true"}}
	if err := c.do(ctx, http.MethodGet, "/api/servers", q, nil, &r); err != nil {
		return nil, err
	}
	logLine("info", "hypervisor hosts listed", map[string]any{"rows": len(r.Servers), "total": int64(r.Meta.Total)})
	if int64(r.Meta.Total) > int64(len(r.Servers)) {
		logLine("warn", "hypervisor host list is truncated (health only — raise SnapshotMaxHosts)", map[string]any{"rows": len(r.Servers), "total": int64(r.Meta.Total)})
	}
	return r.Servers, shapeCheck(len(r.Servers), int64(r.Meta.Total))
}

func (c *vmeClient) listDatastores(ctx context.Context) ([]vmeDatastore, error) {
	var r struct {
		Datastores []vmeDatastore `json:"datastores"`
		Meta       listMeta       `json:"meta"`
	}
	q := url.Values{"max": {strconv.Itoa(SnapshotMaxDatastores)}}
	if err := c.do(ctx, http.MethodGet, "/api/data-stores", q, nil, &r); err != nil {
		return nil, err
	}
	logLine("info", "datastores listed", map[string]any{"rows": len(r.Datastores), "total": int64(r.Meta.Total)})
	return r.Datastores, shapeCheck(len(r.Datastores), int64(r.Meta.Total))
}

// gatherSnapshot builds the check-in snapshot. The instance list is mandatory (no list →
// no snapshot, the check-in goes without it); hosts and datastores are best-effort.
func (c *vmeClient) gatherSnapshot(ctx context.Context) (*hostSnapshot, error) {
	instances, err := c.listInstances(ctx, nil, SnapshotMaxInstances)
	if err != nil {
		return nil, fmt.Errorf("instances: %w", err)
	}
	snap := &hostSnapshot{
		Nodes:       []nodeInfo{},
		Vms:         make([]snapshotVm, 0, len(instances)),
		Volumes:     []volumeInfo{},
		VmsComplete: true,
	}
	for _, in := range instances {
		snap.Vms = append(snap.Vms, toSnapshotVm(in))
	}

	if hosts, err := c.listHosts(ctx); err != nil {
		logLine("warn", "snapshot: host list failed (shipping VMs without host health)", map[string]any{"error": err.Error()})
	} else {
		fillNodes(snap, hosts)
	}

	if stores, err := c.listDatastores(ctx); err != nil {
		logLine("warn", "snapshot: datastore list failed (shipping without volumes)", map[string]any{"error": err.Error()})
	} else {
		fillVolumes(snap, stores)
	}

	if host, _ := os.Hostname(); host != "" {
		snap.Hostname = host
	}
	logLine("info", "snapshot gathered", map[string]any{"nodes": len(snap.Nodes), "vms": len(snap.Vms), "volumes": len(snap.Volumes)})
	return snap, nil
}

func fillNodes(snap *hostSnapshot, hosts []vmeServer) {
	var cpuSum float64
	var cpuNodes int
	for _, h := range hosts {
		n := nodeInfo{Name: h.Name, State: "Down"}
		if strings.EqualFold(h.PowerState, "on") {
			n.State = "Up"
			if s := h.Stats; s != nil {
				if s.CpuUsage != nil {
					c := *s.CpuUsage
					n.CpuPercent = &c
					cpuSum += c
					cpuNodes++
				}
				if s.MaxMemory > 0 {
					tm, fm := s.MaxMemory/bytesPerMB, (s.MaxMemory-s.UsedMemory)/bytesPerMB
					n.TotalMemMB, n.FreeMemMB = &tm, &fm
					snap.TotalMemMB += tm
					snap.FreeMemMB += fm
				}
				if s.MaxStorage > 0 {
					td, fd := s.MaxStorage/bytesPerGB, (s.MaxStorage-s.UsedStorage)/bytesPerGB
					n.TotalDiskGB, n.FreeDiskGB = &td, &fd
					snap.TotalDiskGB += td
					snap.FreeDiskGB += fd
				}
			}
		}
		snap.Nodes = append(snap.Nodes, n)
	}
	if cpuNodes > 0 {
		snap.CpuPercent = cpuSum / float64(cpuNodes)
	}
}

func fillVolumes(snap *hostSnapshot, stores []vmeDatastore) {
	seen := map[string]bool{}
	skipped := 0
	for _, d := range stores {
		if !d.Active || d.StorageSize <= 0 || d.FreeSpace < 0 {
			skipped++
			continue
		}
		name := d.Name
		if seen[name] {
			// Same name in another cloud is a different datastore — keep both, distinguishably.
			name = d.Name + "@" + d.Zone.Name
		}
		seen[name] = true
		size := float64(d.StorageSize) / bytesPerGB
		free := float64(d.FreeSpace) / bytesPerGB
		snap.Volumes = append(snap.Volumes, volumeInfo{
			Name: name, Path: d.Name, FreeGB: free, SizeGB: size,
			PctFree: float64(d.FreeSpace) / float64(d.StorageSize) * 100,
		})
	}
	if skipped > 0 {
		logLine("info", "snapshot: datastores without an active size skipped", map[string]any{"skipped": skipped})
	}
}

func toSnapshotVm(in vmeInstance) snapshotVm {
	v := snapshotVm{
		VmId:           strconv.FormatInt(in.ID, 10),
		Name:           in.Name,
		State:          mapVmState(in.Status),
		MemStartupMB:   in.MaxMemory / bytesPerMB,
		ProcessorCount: int(in.MaxCores),
	}
	if ip := in.primaryIP(); ip != "" {
		v.IpAddress = &ip
	}
	if in.DateCreated != "" {
		dc := in.DateCreated
		v.CreationTime = &dc
	}
	return v
}

// gatherVmStates reports the CURRENT state of specific instances (a refresh_state job, run
// right after an action touched them) in the snapshot's vms shape. ONE list read filtered
// to the requested ids — no per-id GET loop. An id the appliance no longer lists is simply
// omitted, so the control plane drops it (safe: the list read is whole or an error).
func (c *vmeClient) gatherVmStates(ctx context.Context, ids []string) ([]snapshotVm, error) {
	instances, err := c.listInstances(ctx, nil, SnapshotMaxInstances)
	if err != nil {
		return nil, fmt.Errorf("instances: %w", err)
	}
	want := make(map[string]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	out := make([]snapshotVm, 0, len(ids))
	for _, in := range instances {
		if id := strconv.FormatInt(in.ID, 10); want[id] {
			out = append(out, toSnapshotVm(in))
		}
	}
	return out, nil
}

// mapVmState normalizes VME statuses to the control plane's Hyper-V vocabulary so the
// existing UI/logic renders them unchanged. "warning" = provisioned and up with a non-fatal
// flag (see isRunningStatus).
func mapVmState(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "running", "warning":
		return "Running"
	case "stopped":
		return "Off"
	case "suspended":
		return "Paused"
	default:
		return s
	}
}
