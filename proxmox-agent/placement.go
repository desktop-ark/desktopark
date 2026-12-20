package main

import (
	"context"
	"os"
	"sort"
	"strings"
	"sync/atomic"
)

// ──────────────────────────── Clone placement (multi-host balancing) ────────────────────────────
//
// Which node a new clone runs on. Linked clones can target EITHER node because the template's
// disks live on SHARED storage (NFS01) — the delta is created on shared storage too, so the VM
// is runnable cluster-wide; `target` just picks which node runs it.
//
// Default = LEAST-BUSY by VM count (drain new clones onto the node with the most headroom), with a
// ROUND-ROBIN tiebreak so once the cluster is balanced, equal nodes spread evenly instead of
// stacking. Exclude a node from new clones with AGENT_CLONE_EXCLUDE_NODES (comma-separated names).

var placementRR uint64 // round-robin cursor for breaking ties between equally-loaded nodes

// excludedNodes is the set of node names the operator has taken out of clone rotation (drain a
// host for maintenance without stopping the whole pool). Case-insensitive.
func excludedNodes() map[string]bool {
	out := map[string]bool{}
	for _, n := range strings.Split(os.Getenv("AGENT_CLONE_EXCLUDE_NODES"), ",") {
		if n = strings.TrimSpace(n); n != "" {
			out[strings.ToLower(n)] = true
		}
	}
	return out
}

// pickTargetNode chooses the node a new clone should run on: the online, non-excluded node with
// the FEWEST VMs. When the least-loaded nodes are tied, a round-robin cursor breaks it so a
// balanced cluster spreads clones evenly. Returns "" (caller keeps the source node) if it can't
// decide — a best-effort optimization, never a hard failure.
func (a *agent) pickTargetNode(ctx context.Context) string {
	res, err := a.px.clusterResources(ctx)
	if err != nil {
		logLine("warn", "placement: cluster-resources failed — leaving clone on source node", map[string]any{"error": err.Error()})
		return ""
	}

	excl := excludedNodes()
	counts := map[string]int{}  // node -> total VM count (our load signal)
	online := map[string]bool{} // eligible = online AND not excluded
	for _, r := range res {
		switch r.Type {
		case "node":
			if r.Status == "online" && !excl[strings.ToLower(r.Node)] {
				online[r.Node] = true
				if _, ok := counts[r.Node]; !ok {
					counts[r.Node] = 0
				}
			}
		case "qemu":
			counts[r.Node]++
		}
	}
	if len(online) == 0 {
		return ""
	}

	type nc struct {
		name  string
		count int
	}
	elig := make([]nc, 0, len(online))
	for n := range online {
		elig = append(elig, nc{name: n, count: counts[n]})
	}
	// Fewest VMs first; name as a stable secondary so the tie set is deterministic.
	sort.Slice(elig, func(i, j int) bool {
		if elig[i].count != elig[j].count {
			return elig[i].count < elig[j].count
		}
		return elig[i].name < elig[j].name
	})

	// Round-robin only among the least-loaded (tied) group.
	min := elig[0].count
	tie := make([]string, 0, len(elig))
	for _, e := range elig {
		if e.count == min {
			tie = append(tie, e.name)
		}
	}
	if len(tie) == 1 {
		return tie[0]
	}
	idx := atomic.AddUint64(&placementRR, 1) - 1
	return tie[int(idx%uint64(len(tie)))]
}
