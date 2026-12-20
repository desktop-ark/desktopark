package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// agent holds config and is the receiver for all HTTP handlers.
type agent struct {
	apiKey           string
	vhdBasePath      string
	templateBasePath string
	defaultSwitch    string
	clusterEnabled   bool
	clusterName      string
	// remoteExec runs the host-side WRITE path (clone / delete) on a cluster node via
	// Invoke-Command instead of locally — the RAS-style OFF-NODE deployment. Requires
	// clusterEnabled + clusterName. Reads already fan out off-node via -Cluster; only
	// writes (which touch CSV storage + offline VHD mounts) must execute on a node.
	remoteExec       bool
	// clusterSeedNode is an OPTIONAL preferred cluster NODE for off-node WinRM writes. When
	// set + Up it's used; otherwise the agent resolves any Up node at write time
	// (resolveWriteNode), so no single node is a write-path SPOF. NOTE: for failover to work,
	// WinRM + the service account's admin rights must exist on ALL nodes, not just this one.
	clusterSeedNode string
	// nodeCredsConfigured is true when AGENT_NODE_ADMIN_USER/PASS are both set → remote
	// Invoke-Command runs with an explicit -Credential (built in the child powershell from
	// $env:, never on argv or in Go memory). Unset → integrated auth as the service account.
	nodeCredsConfigured bool
	tlsCert             string
	tlsKey           string
	// adCleanupEnabled gates best-effort AD computer-account removal when a desktop
	// is deleted. Off by default — many hosts won't have OU rights.
	adCleanupEnabled bool
	// adUsersEnabled gates AD user + group provisioning (create_ad_user /
	// disable_ad_user jobs). Off by default; needs a service account with create-user
	// rights on the target OU and write access to the grant groups.
	adUsersEnabled bool
	// guestCredsConfigured is true when AGENT_GUEST_ADMIN_USER/PASS are both set,
	// enabling PowerShell Direct features (session control, guest ops). The password
	// is NEVER stored in Go — it stays in the process env and is read by the child
	// powershell via $env:, so it never appears on a command line.
	guestCredsConfigured bool
	// healthAuthRequired gates /api/health behind the API key. It's false only
	// when the agent binds to loopback (local monitoring on the host itself);
	// the moment we expose the agent to the management LAN, health — which spawns
	// powershell and leaks host inventory — must require the key too.
	healthAuthRequired bool
	// powerOnSem caps concurrent lazy power-ons (the "boot the desktop when a user
	// connects" policy). Buffered to MaxConcurrentPowerOns so a reconnection flood
	// can't stampede every stopped desktop on at once (boot-storm protection).
	powerOnSem chan struct{}
}

// isLoopbackBind reports whether the agent is bound to a loopback-only address,
// i.e. unreachable from the network. Anything else (0.0.0.0, ::, a LAN IP) is
// treated as exposed and triggers the TLS/auth guards.
func isLoopbackBind(bind string) bool {
	switch strings.ToLower(strings.TrimSpace(bind)) {
	case "localhost":
		return true
	}
	ip := net.ParseIP(bind)
	return ip != nil && ip.IsLoopback()
}

func main() {
	// No timestamp prefix from stdlib — we emit our own via logLine.
	log.SetFlags(0)

	// ── Subcommands (Windows service lifecycle) ──
	// `install` / `uninstall` manage the service; `run` (or no arg) runs the
	// server — as a Windows service when launched by the SCM, else in console.
	if len(os.Args) > 1 {
		switch strings.ToLower(os.Args[1]) {
		case "install":
			if err := installService(os.Args[2:]); err != nil {
				log.Fatalf("[HYPERV-AGENT] FATAL: install failed: %v", err)
			}
			return
		case "uninstall":
			if err := uninstallService(os.Args[2:]); err != nil {
				log.Fatalf("[HYPERV-AGENT] FATAL: uninstall failed: %v", err)
			}
			return
		case "run":
			// fall through to run
		default:
			log.Fatalf("[HYPERV-AGENT] FATAL: unknown command %q (use: install | uninstall | run)", os.Args[1])
		}
	}

	isService, err := runningAsService()
	if err != nil {
		log.Fatalf("[HYPERV-AGENT] FATAL: could not determine service context: %v", err)
	}
	if isService {
		runService()
		return
	}
	runConsole()
}

// buildServer reads config from env (fail loud) and assembles the agent + HTTP
// server. Shared by the console and Windows-service run paths.
func buildServer() (*http.Server, *agent, string, bool) {
	// Set up central log shipping early so even startup lines are captured (they
	// buffer until the shipper goroutine starts alongside the worker). nil if the
	// ingest env isn't configured → local-only logging.
	shipper = newLogShipper()
	// Metric shipper — same ingest config as logs; fans the reconcile-tick snapshot
	// to the metric topic for alerting. nil when ingest isn't configured.
	metricShipper = newMetricShipper()

	apiKey := os.Getenv("AGENT_API_KEY")
	if apiKey == "" {
		log.Fatal("[HYPERV-AGENT] FATAL: AGENT_API_KEY env var is required")
	}

	vhdBasePath := os.Getenv("AGENT_VHD_BASE_PATH")
	if vhdBasePath == "" {
		log.Fatal("[HYPERV-AGENT] FATAL: AGENT_VHD_BASE_PATH env var is required (e.g. C:\\VMs\\Disks)")
	}

	templateBasePath := os.Getenv("AGENT_TEMPLATE_BASE_PATH")
	if templateBasePath == "" {
		log.Fatal("[HYPERV-AGENT] FATAL: AGENT_TEMPLATE_BASE_PATH env var is required (e.g. C:\\VMs\\Templates)")
	}

	defaultSwitch := os.Getenv("AGENT_DEFAULT_SWITCH")
	if defaultSwitch == "" {
		log.Fatal("[HYPERV-AGENT] FATAL: AGENT_DEFAULT_SWITCH env var is required (e.g. \"Default Switch\")")
	}

	// Cluster mode — when set, rdp-info resolves a VM's live IP across a Failover
	// Cluster instead of only the local host. Explicit + fail-loud so a typo'd
	// flag surfaces as an error rather than silently disabling cluster lookup.
	clusterEnabled := false
	if v := os.Getenv("AGENT_CLUSTER_ENABLED"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			log.Fatalf("[HYPERV-AGENT] FATAL: invalid AGENT_CLUSTER_ENABLED: %q (use true/false)", v)
		}
		clusterEnabled = b
	}
	// Optional — only when the agent runs OFF a cluster node and must target the
	// cluster by name. On a node, omit it and Get-ClusterNode runs locally.
	clusterName := os.Getenv("AGENT_CLUSTER_NAME")
	if clusterName != "" && !clusterEnabled {
		log.Fatal("[HYPERV-AGENT] FATAL: AGENT_CLUSTER_NAME set but AGENT_CLUSTER_ENABLED is not true")
	}

	// Remote execution — run the WRITE path on a cluster node via Invoke-Command
	// (off-node / RAS-style deploy). Fail loud on a bad value; require cluster + name,
	// since off-node exec targets the cluster by name and lands the clone on a member.
	remoteExec := false
	if v := os.Getenv("AGENT_REMOTE_EXEC"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			log.Fatalf("[HYPERV-AGENT] FATAL: invalid AGENT_REMOTE_EXEC: %q (use true/false)", v)
		}
		remoteExec = b
	}
	if remoteExec && (!clusterEnabled || clusterName == "") {
		log.Fatal("[HYPERV-AGENT] FATAL: AGENT_REMOTE_EXEC=true requires AGENT_CLUSTER_ENABLED=true and AGENT_CLUSTER_NAME set (off-node exec targets the cluster by name)")
	}
	// Seed node — OPTIONAL preferred WinRM entry point for off-node writes. When set and Up
	// it's used (stable, backward-compatible); when unset OR down the agent resolves any Up
	// cluster node dynamically (resolveWriteNode). So a single node loss no longer blocks the
	// write path, and onboarding a new cluster needs only the cluster name — no seed to pick.
	clusterSeedNode := os.Getenv("AGENT_CLUSTER_SEED_NODE")
	// Explicit node credentials for remote Invoke-Command (both or neither; fail loud).
	// Kept in the process env (read by the child powershell via $env:), NOT captured into
	// Go — mirrors the guest-creds pattern so the secret never lands on a command line.
	nodeUser := os.Getenv("AGENT_NODE_ADMIN_USER")
	nodePass := os.Getenv("AGENT_NODE_ADMIN_PASS")
	if (nodeUser == "") != (nodePass == "") {
		log.Fatal("[HYPERV-AGENT] FATAL: AGENT_NODE_ADMIN_USER and AGENT_NODE_ADMIN_PASS must be set together")
	}
	nodeCredsConfigured := nodeUser != "" && nodePass != ""

	// AD computer-account removal on desktop delete. Off unless explicitly enabled;
	// fail loud on a malformed value (no silent fallback).
	adCleanupEnabled := false
	if v := os.Getenv("AGENT_AD_CLEANUP_ENABLED"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			log.Fatalf("[HYPERV-AGENT] FATAL: invalid AGENT_AD_CLEANUP_ENABLED: %q (use true/false)", v)
		}
		adCleanupEnabled = b
	}

	// AD user + group provisioning. Off unless explicitly enabled; fail loud on a
	// malformed value (no silent fallback).
	adUsersEnabled := false
	if v := os.Getenv("AGENT_AD_USERS_ENABLED"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			log.Fatalf("[HYPERV-AGENT] FATAL: invalid AGENT_AD_USERS_ENABLED: %q (use true/false)", v)
		}
		adUsersEnabled = b
	}

	// Guest credentials for PowerShell Direct (session control + guest ops). Both or
	// neither — a half config is a fail-loud error, not a silent half-enable. The
	// values are intentionally NOT captured into the agent struct: they remain in the
	// process env so child powershell reads them via $env: (keeps them off any cmdline).
	guestUser := os.Getenv("AGENT_GUEST_ADMIN_USER")
	guestPass := os.Getenv("AGENT_GUEST_ADMIN_PASS")
	if (guestUser == "") != (guestPass == "") {
		log.Fatal("[HYPERV-AGENT] FATAL: AGENT_GUEST_ADMIN_USER and AGENT_GUEST_ADMIN_PASS must be set together")
	}
	guestCredsConfigured := guestUser != "" && guestPass != ""

	portStr := envOr("AGENT_PORT", "5500")
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 || port > 65535 {
		log.Fatalf("[HYPERV-AGENT] FATAL: invalid AGENT_PORT: %q", portStr)
	}

	bind := envOr("AGENT_BIND", "127.0.0.1")
	loopback := isLoopbackBind(bind)

	// TLS — required to expose the agent off-box (the central admin reaches it over
	// the management LAN). Both cert + key or neither; fail loud on a half config.
	tlsCert := os.Getenv("AGENT_TLS_CERT")
	tlsKey := os.Getenv("AGENT_TLS_KEY")
	if (tlsCert == "") != (tlsKey == "") {
		log.Fatal("[HYPERV-AGENT] FATAL: AGENT_TLS_CERT and AGENT_TLS_KEY must be set together")
	}

	// Guard: never serve the API in cleartext to the network. A non-loopback bind
	// with no TLS would leak the API key + RDP info on the wire — refuse it unless
	// the operator explicitly accepts the risk (e.g. TLS terminated by a tunnel).
	if !loopback && tlsCert == "" {
		if allow, _ := strconv.ParseBool(os.Getenv("AGENT_ALLOW_INSECURE")); !allow {
			log.Fatalf("[HYPERV-AGENT] FATAL: bind %q is network-reachable but TLS is not configured. "+
				"Set AGENT_TLS_CERT/AGENT_TLS_KEY, or bind 127.0.0.1, or set AGENT_ALLOW_INSECURE=true "+
				"(only if TLS is terminated upstream, e.g. a tunnel).", bind)
		}
		logLine("warn", "AGENT_ALLOW_INSECURE=true — serving cleartext on a network bind; ensure TLS is terminated upstream", nil)
	}

	a := &agent{
		apiKey:           apiKey,
		vhdBasePath:      vhdBasePath,
		templateBasePath: templateBasePath,
		defaultSwitch:    defaultSwitch,
		clusterEnabled:   clusterEnabled,
		clusterName:      clusterName,
		remoteExec:          remoteExec,
		clusterSeedNode:     clusterSeedNode,
		nodeCredsConfigured: nodeCredsConfigured,
		tlsCert:             tlsCert,
		tlsKey:           tlsKey,
		adCleanupEnabled: adCleanupEnabled,
		adUsersEnabled:   adUsersEnabled,
		guestCredsConfigured: guestCredsConfigured,
		// Exposed off-box → health must require the key too.
		healthAuthRequired: !loopback,
		powerOnSem:         make(chan struct{}, MaxConcurrentPowerOns),
	}

	// ── Routes — Go 1.22 method-prefixed patterns ──

	mux := http.NewServeMux()

	// Health — requireAuth waives the key only when bound to loopback (local
	// monitoring); when exposed to the LAN it enforces the key like everything else.
	mux.HandleFunc("GET /api/health", a.requireAuth(a.handleHealth))

	// Templates — auth required
	mux.HandleFunc("GET /api/templates", a.requireAuth(a.handleListTemplates))
	mux.HandleFunc("POST /api/templates", a.requireAuth(a.handleCreateTemplate))

	// VMs — auth required
	mux.HandleFunc("GET /api/vms", a.requireAuth(a.handleListVms))
	mux.HandleFunc("GET /api/vms/{id}", a.requireAuth(a.handleGetVm))
	mux.HandleFunc("POST /api/vms", a.requireAuth(a.handleCreateVm))
	mux.HandleFunc("DELETE /api/vms/{id}", a.requireAuth(a.handleDeleteVm))

	// Desktops (VDI differencing clone + offline rename) — auth required
	mux.HandleFunc("POST /api/desktops", a.requireAuth(a.handleCreateDesktop))
	mux.HandleFunc("POST /api/vms/{id}/start", a.requireAuth(a.handleStartVm))
	mux.HandleFunc("POST /api/vms/{id}/stop", a.requireAuth(a.handleStopVm))
	mux.HandleFunc("POST /api/vms/{id}/force-stop", a.requireAuth(a.handleForceStopVm))
	// Lazy power-on at connect — the relay calls this before resolving the live IP
	// when the desktop's pool has "power on when a user connects" enabled.
	mux.HandleFunc("POST /api/vms/{id}/ensure-running", a.requireAuth(a.handleEnsureRunning))

	// Snapshots — auth required
	mux.HandleFunc("GET /api/vms/{id}/snapshots", a.requireAuth(a.handleListSnapshots))
	mux.HandleFunc("POST /api/vms/{id}/snapshots", a.requireAuth(a.handleCreateSnapshot))
	mux.HandleFunc("POST /api/vms/{id}/snapshots/{snapshotId}/revert", a.requireAuth(a.handleRevertSnapshot))
	mux.HandleFunc("DELETE /api/vms/{id}/snapshots/{snapshotId}", a.requireAuth(a.handleDeleteSnapshot))

	// RDP — auth required
	mux.HandleFunc("GET /api/vms/{id}/rdp-info", a.requireAuth(a.handleRdpInfo))

	// Sessions (helpdesk live support via PowerShell Direct) — auth required
	mux.HandleFunc("GET /api/vms/{id}/sessions", a.requireAuth(a.handleListSessions))
	mux.HandleFunc("POST /api/vms/{id}/sessions/{sessionId}/disconnect", a.requireAuth(a.handleDisconnectSession))
	mux.HandleFunc("POST /api/vms/{id}/sessions/{sessionId}/logoff", a.requireAuth(a.handleLogoffSession))
	mux.HandleFunc("POST /api/vms/{id}/sessions/{sessionId}/message", a.requireAuth(a.handleMessageSession))
	mux.HandleFunc("POST /api/vms/{id}/shadow", a.requireAuth(a.handleShadow))

	addr := fmt.Sprintf("%s:%d", bind, port)
	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 15 * time.Second,
	}
	return srv, a, addr, loopback
}

// serve starts the HTTP(S) server. Blocks until the server stops.
func (a *agent) serve(srv *http.Server, loopback bool) error {
	if a.tlsCert != "" {
		logLine("info", "transport: HTTPS (TLS enabled)", nil)
		return srv.ListenAndServeTLS(a.tlsCert, a.tlsKey)
	}
	logLine("info", fmt.Sprintf("transport: HTTP (loopback=%t)", loopback), nil)
	return srv.ListenAndServe()
}

func logStartup(a *agent, addr string, loopback bool) {
	logLine("info", fmt.Sprintf("listening on %s", addr), nil)
	logLine("info", fmt.Sprintf("vhd base path: %s", a.vhdBasePath), nil)
	logLine("info", fmt.Sprintf("template base path: %s", a.templateBasePath), nil)
	logLine("info", fmt.Sprintf("AD cleanup on delete: %t", a.adCleanupEnabled), nil)
	logLine("info", fmt.Sprintf("AD user provisioning: %t", a.adUsersEnabled), nil)
	logLine("info", fmt.Sprintf("guest ops (PowerShell Direct): %t", a.guestCredsConfigured), nil)
	logLine("info", fmt.Sprintf("max concurrent power-ons (connect): %d", MaxConcurrentPowerOns), nil)
	logLine("info", fmt.Sprintf("default switch: %s", a.defaultSwitch), nil)
	if a.clusterEnabled {
		target := a.clusterName
		if target == "" {
			target = "local node"
		}
		logLine("info", fmt.Sprintf("cluster mode: ENABLED (target: %s)", target), nil)
	} else {
		logLine("info", "cluster mode: disabled (standalone host)", nil)
	}
}

// startBackgroundWorkers launches the in-process goroutines that ride alongside
// the HTTP server: central log shipping and the pool worker (queue consumer +
// optional Service Bus wake listener). It is the SINGLE source of truth for that
// wiring, called by BOTH the console and Windows-service run paths — previously
// each path had its own copy and they drifted (the service path silently skipped
// cluster-id resolution + the wake listener, disabling Service Bus). The worker is
// a no-op unless --worker / AGENT_WORKER_ENABLED is set.
func startBackgroundWorkers(ctx context.Context, a *agent) {
	if shipper != nil {
		go shipper.run(ctx)
	}
	wk, ok := newWorker(a)
	if !ok {
		// No silent no-op: the #1 cause of "my pool never provisions" is an agent
		// installed without --worker. Say so loudly at startup instead of going
		// quiet, so the operator sees it in the logs immediately.
		logLine("warn", "pool worker DISABLED — this agent serves inbound host-management only and will NOT provision pool desktops; reinstall with --worker (+ --web-url, --internal-secret, --workspace, --db-identifier) to enable", nil)
		return
	}
	// Resolve the cluster identity ONCE up front so run() and the wake listener use
	// the same routing key (queue name + claim scope).
	wk.clusterID = a.resolveClusterID(ctx)
	logLine("info", "worker cluster identity", map[string]any{"clusterID": wk.clusterID})
	go wk.run(ctx)
	// Optional Service Bus wake doorbell — near-instant job pickup on top of the poll
	// loop (no-op unless AGENT_SB_CONN is set).
	go wk.runWakeListener(ctx)

	// ── Session-presence prober: DISABLED (2026-07) ──────────────────────────────
	// The read-only "who's logged into each desktop" prober (presence.go) is wired OUT
	// on purpose. It reads sessions with `quser` over PowerShell Direct, which needs a
	// GUEST credential = either a dedicated local-admin service account on the desktops
	// OR a KVP publisher deployed by GPO. We chose NOT to take on that guest-side
	// footprint. The direction instead is an OS-level kick-safeguard (RDP refuse-to-
	// take-over an occupied desktop at connect time), which needs no guest cred / GPO.
	// The implementation is preserved (presence.go + the -session-probe install flag,
	// both dormant) for a future revisit. To re-enable: restore the block below + the
	// flag/env in service_windows.go.
	//   prober, probeOk := newSessionProber(a)
	//   if probeOk {
	//       prober.clusterID = wk.clusterID
	//       go prober.run(ctx)
	//   }
}

// runConsole runs the server in the foreground with Ctrl-C / SIGTERM handling.
func runConsole() {
	srv, a, addr, loopback := buildServer()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	startBackgroundWorkers(ctx, a)

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		sig := <-sigCh
		logLine("info", fmt.Sprintf("received %s, shutting down", sig), nil)
		cancel()
		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), time.Duration(ShutdownTimeout)*time.Second)
		defer shutdownCancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	logStartup(a, addr, loopback)
	if err := a.serve(srv, loopback); err != nil && err != http.ErrServerClosed {
		logLine("error", fmt.Sprintf("server error: %s", err), nil)
		os.Exit(1)
	}
	logLine("info", "shutdown complete", nil)
}
