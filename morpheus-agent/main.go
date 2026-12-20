package main

// ============================================================================
// morpheus-agent — HPE VM Essentials / Morpheus executor.
//
// The VME counterpart to proxmox-agent: same ROLE (turn a provisioning job into a ready
// desktop and tear it down) against the Morpheus REST API. Pure HTTPS, so it runs OFF the
// cluster on a small Linux VM, like the Proxmox agent.
// Replaces the never-deployed push-model hpe-agent/.
//
// SLICE 1: config + auth (OAuth password grant, token in memory only) + TLS pin +
// READ-ONLY `--discover` / `--snapshots`, to find the ids a pool needs.
//
// SLICE 2 (this): the pull-model worker ported from proxmox-agent — check-in → claim →
// job-result, the inventory snapshot, optional Service Bus wake — and the executors:
// create_desktop (provision from a virtual image), delete_desktop/delete_vm (name-verified),
// start_vm / stop_vm / force_stop_vm, refresh_state. Every job ends done or failed with a
// reason — never stuck "running" or "deleting".
//
// NOT YET: domain join / in-guest specialization, restart, recycle. UNTESTED against a live
// appliance: the provision body is the shape a manual deploy proved works; the delete and
// power endpoints follow the Morpheus API reference (see VERIFY notes in instances.go /
// snapshot.go). Treat Morpheus support as a preview until it has run against a real
// appliance.
//
// Usage:
//   morpheus-agent --env-file ./agent.env                     # run the worker (default)
//   morpheus-agent --env-file ./agent.env --discover          # read-only id listing
//   morpheus-agent --env-file ./agent.env --snapshots <id>    # read-only snapshot listing
// ============================================================================

import (
	"context"
	"flag"
	"log"
	"os"
	"os/signal"
	"syscall"
)

// buildStamp is injected at build time via -ldflags "-X main.buildStamp=..." so a stale
// binary is obvious at a glance.
var buildStamp = "dev"

func main() {
	log.SetFlags(0) // we emit our own RFC3339 timestamps

	envFile := flag.String("env-file", "", "path to a KEY=VALUE env file (values taken literally; must be chmod 600)")
	discover := flag.Bool("discover", false, "READ-ONLY: list clouds, groups, clusters, hosts, networks, datastores, plans, images and instances with their ids")
	snapshotsOf := flag.Int64("snapshots", 0, "READ-ONLY: list the snapshots of one instance id")
	flag.Parse()

	if *envFile != "" {
		if err := loadEnvFile(*envFile); err != nil {
			log.Fatalf("[MORPHEUS-AGENT] FATAL: %s", err)
		}
	}

	cfg := loadVMEConfig()
	c := newVMEClient(cfg)

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	if *discover || *snapshotsOf > 0 {
		logLine("info", "starting morpheus-agent (read-only listing)", map[string]any{"build": buildStamp, "appliance": cfg.baseURL})
		var err error
		if *snapshotsOf > 0 {
			err = runSnapshots(ctx, c, os.Stdout, *snapshotsOf)
		} else {
			err = runDiscover(ctx, c, os.Stdout)
		}
		if err != nil {
			logLine("error", "run failed", map[string]any{"error": err.Error()})
			os.Exit(1)
		}
		return
	}

	wk := newWorker(c)
	logLine("info", "starting morpheus-agent (worker)", map[string]any{"build": buildStamp, "appliance": cfg.baseURL, "cluster": wk.clusterID})
	wk.run(ctx) // blocks until SIGINT/SIGTERM; in-flight jobs are left for the control plane to reclaim
	logLine("info", "shutdown complete", nil)
}
