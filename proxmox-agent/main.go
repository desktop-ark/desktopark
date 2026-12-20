package main

// ============================================================================
// proxmox-agent — Proxmox VE executor (Phase 1: clone + delete).
//
// The Proxmox counterpart to hyperv-remote-agent. Same ROLE — turn a provisioning
// request into a ready desktop and tear it down — but against the Proxmox VE REST API +
// cloud-init instead of PowerShell/WinRM. Because it's pure HTTPS (no OS coupling), it
// runs OFF the cluster on a small Linux VM (managed by systemd), per the deploy plan.
//
// PHASE 1 (this): a standalone binary exposing a DIRECT HTTP API (health / list / clone /
// delete / power) — the manual test path that proves clone+delete against a real Proxmox
// host, no control-plane changes. This is how the Hyper-V agent was first bootstrapped.
//
// PHASE 2 (next): lift hyperv-remote-agent/worker.go (the provider-agnostic queue
// consumer: /api/internal/vdi/checkin → job-result) and add a `proxmox` provider +
// dispatch routing in web/ so the reconciler can enqueue jobs to this executor.
// ============================================================================

import (
	"context"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// buildStamp is injected at build time via -ldflags "-X main.buildStamp=...". It's the
// unambiguous "which binary is running" marker — logged at startup + returned by /api/health —
// so a redeploy that didn't actually take (stale process / wrong path) is obvious at a glance.
// Uncommitted changes share a git sha, so the stamp carries a build TIMESTAMP, not just the sha.
var buildStamp = "dev"

func main() {
	log.SetFlags(0) // we emit our own RFC3339 timestamps via logLine

	a, addr, loopback := buildAgent()

	mux := http.NewServeMux()
	// Health — key waived only on a loopback bind (see requireAuth).
	mux.HandleFunc("GET /api/health", a.requireAuth(a.handleHealth))
	// Inventory (manual verification + the future snapshot source).
	mux.HandleFunc("GET /api/vms", a.requireAuth(a.handleListVms))
	// Clone a desktop off a template.
	mux.HandleFunc("POST /api/desktops", a.requireAuth(a.handleCreateDesktop))
	// Destroy a desktop clone.
	mux.HandleFunc("DELETE /api/vms/{id}", a.requireAuth(a.handleDeleteVm))
	// Power.
	mux.HandleFunc("POST /api/vms/{id}/start", a.requireAuth(a.handleStartVm))
	mux.HandleFunc("POST /api/vms/{id}/stop", a.requireAuth(a.handleStopVm))

	// Debug (gated by AGENT_DEBUG_ENDPOINTS): isolate rename + join on an existing clone and
	// inspect guest identity, without the production auto-destroy / final reboot.
	if debugEndpointsEnabled() {
		mux.HandleFunc("GET /api/vms/{id}/guest-state", a.requireAuth(a.handleGuestState))
		mux.HandleFunc("POST /api/vms/{id}/specialize-debug", a.requireAuth(a.handleSpecializeDebug))
		logLine("warn", "DEBUG endpoints enabled (guest-state, specialize-debug)", nil)
	}

	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: ServerReadHeaderTimeout,
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// Root context for every request: cancelling it on shutdown unwinds any in-flight
	// clone/delete instead of severing it mid-Proxmox-call.
	srv.BaseContext = func(net.Listener) context.Context { return ctx }

	// Background: pool worker (outbound check-in that ships the host-health snapshot to the
	// control plane + drains action jobs) and the optional Service Bus wake listener. No-op
	// unless AGENT_WORKER_ENABLED=true (+ web/secret/workspace/db).
	startBackgroundWorkers(ctx, a)

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		sig := <-sigCh
		logLine("info", "received signal, shutting down", map[string]any{"signal": sig.String()})
		cancel()
		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), ShutdownTimeout)
		defer shutdownCancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	logLine("info", "starting proxmox-agent", map[string]any{
		"addr": addr, "node": a.defaultNode, "inboundTLS": a.inTLSCert != "", "build": buildStamp,
	})

	var err error
	if a.inTLSCert != "" {
		err = srv.ListenAndServeTLS(a.inTLSCert, a.inTLSKey)
	} else {
		logLine("info", "transport: HTTP", map[string]any{"loopback": loopback})
		err = srv.ListenAndServe()
	}
	if err != nil && err != http.ErrServerClosed {
		logLine("error", "server error", map[string]any{"detail": err.Error()})
		os.Exit(1)
	}
	// Give an in-flight clone/delete a moment to unwind on shutdown.
	time.Sleep(100 * time.Millisecond)
	logLine("info", "shutdown complete", nil)
}
