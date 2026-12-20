//go:build windows

package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const (
	serviceName    = "HyperVRemoteAgent"
	serviceDisplay = "DesktopArk Hyper-V Remote Agent"
	serviceDesc    = "DesktopArk Hyper-V REMOTE provisioning agent (off-node, Invoke-Command) (clone, offline domain-join, VM lifecycle)."
)

// resolveServiceName returns THIS instance's Windows service name. One dedicated
// management box runs one agent process PER CLUSTER, so the name must be per-instance
// rather than the fixed const — otherwise two services collide. The install writes it
// into the service's own scoped Environment (AGENT_SERVICE_NAME), which the SCM applies
// to the process, so the running service reads back exactly its own name. Falls back to
// the legacy const for a single-instance install that predates the flag.
func resolveServiceName() string {
	if n := os.Getenv("AGENT_SERVICE_NAME"); n != "" {
		return n
	}
	return serviceName
}

// runningAsService reports whether we were launched by the Windows SCM.
func runningAsService() (bool, error) {
	return svc.IsWindowsService()
}

// scmHandler bridges the SCM control protocol to the HTTP server lifecycle.
type scmHandler struct{}

func (h *scmHandler) Execute(_ []string, r <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	const accepted = svc.AcceptStop | svc.AcceptShutdown
	changes <- svc.Status{State: svc.StartPending}

	srv, a, addr, loopback := buildServer()
	logStartup(a, addr, loopback)

	// In-process background goroutines (log shipping + pool worker + wake listener).
	// Shared with the console path via startBackgroundWorkers so the two entry points
	// can never drift again.
	wctx, wcancel := context.WithCancel(context.Background())
	defer wcancel()
	startBackgroundWorkers(wctx, a)

	errCh := make(chan error, 1)
	go func() { errCh <- a.serve(srv, loopback) }()

	changes <- svc.Status{State: svc.Running, Accepts: accepted}
	for {
		select {
		case c := <-r:
			switch c.Cmd {
			case svc.Interrogate:
				changes <- c.CurrentStatus
			case svc.Stop, svc.Shutdown:
				changes <- svc.Status{State: svc.StopPending}
				wcancel()
				ctx, cancel := context.WithTimeout(context.Background(), time.Duration(ShutdownTimeout)*time.Second)
				_ = srv.Shutdown(ctx)
				cancel()
				return false, 0
			default:
				logLine("warn", fmt.Sprintf("unexpected SCM control: %d", c.Cmd), nil)
			}
		case err := <-errCh:
			if err != nil && err != http.ErrServerClosed {
				logLine("error", fmt.Sprintf("server error: %s", err), nil)
				return false, 1
			}
			return false, 0
		}
	}
}

// runService runs under the SCM. Service stdout/stderr go nowhere, so we tee
// logs to a file under ProgramData to keep start-up failures debuggable.
func runService() {
	svcName := resolveServiceName()
	// Per-instance log dir keyed on the service name so N cluster agents on the same
	// box don't all append to one agent.log (which would interleave into noise).
	logDir := filepath.Join(os.Getenv("ProgramData"), "DesktopArk", svcName)
	if err := os.MkdirAll(logDir, 0o755); err == nil {
		if f, err := os.OpenFile(filepath.Join(logDir, "agent.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644); err == nil {
			log.SetOutput(f)
		}
	}
	if err := svc.Run(svcName, &scmHandler{}); err != nil {
		logLine("error", fmt.Sprintf("service run failed: %s", err), nil)
		os.Exit(1)
	}
}

// installService registers the agent as an auto-start Windows service. Config is
// passed as flags and written to the service's OWN Environment key (REG_MULTI_SZ),
// so secrets are scoped to the service rather than machine-wide.
func installService(args []string) error {
	fs := flag.NewFlagSet("install", flag.ContinueOnError)
	svcName := fs.String("service-name", serviceName, "Windows service name (unique per cluster when many agents share one box, e.g. HyperVRemoteAgent-cluster01)")
	displayName := fs.String("display-name", "", "service display name (defaults to the standard name; set per cluster for a readable Services list)")
	apiKey := fs.String("api-key", "", "agent API key (required)")
	vhdBase := fs.String("vhd-base", "", "VHD base path, e.g. C:\\ClusterStorage\\Volume1\\VMs (required)")
	tmplBase := fs.String("template-base", "", "template base path (required)")
	sw := fs.String("switch", "", "default vSwitch name (required)")
	bind := fs.String("bind", "127.0.0.1", "bind address (0.0.0.0 to expose; needs TLS or -allow-insecure)")
	port := fs.Int("port", 5500, "listen port")
	tlsCert := fs.String("tls-cert", "", "TLS certificate path (PEM)")
	tlsKey := fs.String("tls-key", "", "TLS private key path (PEM)")
	cluster := fs.Bool("cluster", false, "enable failover-cluster mode")
	clusterName := fs.String("cluster-name", "", "cluster name (required off a cluster node / for remote-exec)")
	// Off-node (RAS-style) execution: the agent runs on a management box, not a cluster
	// node, and ships the write path to a seed node via WinRM. Previously the installer
	// could NOT set these — an off-node install meant hand-editing the registry env.
	remoteExec := fs.Bool("remote-exec", false, "run the write path on a cluster node via Invoke-Command (off-node deploy; requires -cluster, -cluster-name)")
	seedNode := fs.String("cluster-seed-node", "", "OPTIONAL preferred cluster node for WinRM writes, e.g. HV-NODE01; omit to auto-pick any Up node (no single-node SPOF, and onboarding needs only the cluster name)")
	nodeUser := fs.String("node-user", "", `node local-admin for remote Invoke-Command, e.g. DOMAIN\svc-vdi-agent (integrated auth if omitted)`)
	nodePass := fs.String("node-pass", "", "node local-admin password (required with -node-user)")
	allowInsecure := fs.Bool("allow-insecure", false, "allow a non-loopback bind without TLS (TLS terminated upstream)")
	account := fs.String("account", "", `run-as account, e.g. DOMAIN\svc-vdi-agent (required for offline domain join)`)
	password := fs.String("password", "", "run-as account password")
	guestUser := fs.String("guest-user", "", `guest local-admin account for PowerShell Direct, e.g. .\svc-helpdesk (enables session/guest ops)`)
	guestPass := fs.String("guest-pass", "", "guest local-admin password (required with -guest-user)")
	adCleanup := fs.Bool("ad-cleanup", false, "remove the AD computer account when a desktop is deleted (needs delete rights on the OU)")
	adUsers := fs.Bool("ad-users", false, "enable AD user + group provisioning (create/disable_ad_user jobs; needs a service account with create-user rights on the target OU)")
	worker := fs.Bool("worker", false, "enable the pool job-queue worker (drains the control-plane queue)")
	// -session-probe (read-only who's-logged-in feed) is DISABLED — it needs a guest cred
	// (local-admin service account or a GPO-deployed KVP publisher), which we chose not to
	// adopt. Kept commented for a future revisit; see the note in main.go + presence.go.
	// sessionProbe := fs.Bool("session-probe", false, "enable the read-only session-presence prober")
	webURL := fs.String("web-url", "", "control-plane base URL (required with -worker)")
	internalSecret := fs.String("internal-secret", "", "x-internal-secret value (required with -worker)")
	workerWorkspace := fs.String("workspace", "", "tenant workspace (required with -worker)")
	dbIdentifier := fs.String("db-identifier", "", "tenant dbIdentifier (required with -worker)")
	ingestURL := fs.String("ingest-url", "", "central log-ingest gateway base URL (optional; enables log shipping)")
	ingestKey := fs.String("ingest-api-key", "", "API key for the log-ingest gateway (required with -ingest-url)")
	sbConn := fs.String("sb-conn", "", "Service Bus connection string (optional; enables the wake doorbell for near-instant job pickup — needs Manage rights so the agent can auto-create its own per-cluster queue)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	// Secret flags fall back to env so a deploy wrapper can pass them via the child
	// process ENVIRONMENT rather than argv (argv is briefly world-readable to any admin
	// via Get-Process — a real leak on a box that holds every cluster's admin creds).
	// The flag still wins when set; the env fallback only fills an empty flag. Applied
	// BEFORE validation so an env-supplied secret satisfies the both-or-neither checks.
	fillFromEnv := func(p *string, env string) {
		if *p == "" {
			*p = os.Getenv(env)
		}
	}
	fillFromEnv(apiKey, "AGENT_API_KEY")
	fillFromEnv(internalSecret, "AGENT_INTERNAL_SECRET")
	fillFromEnv(nodePass, "AGENT_NODE_ADMIN_PASS")
	fillFromEnv(guestPass, "AGENT_GUEST_ADMIN_PASS")
	fillFromEnv(ingestKey, "AGENT_INGEST_API_KEY")
	fillFromEnv(sbConn, "AGENT_SB_CONN")
	fillFromEnv(password, "AGENT_RUNAS_PASSWORD")

	if (*ingestURL == "") != (*ingestKey == "") {
		return fmt.Errorf("--ingest-url and --ingest-api-key must be set together")
	}
	if *apiKey == "" || *vhdBase == "" || *tmplBase == "" || *sw == "" {
		return fmt.Errorf("--api-key, --vhd-base, --template-base and --switch are required")
	}
	if *worker && (*webURL == "" || *internalSecret == "" || *workerWorkspace == "" || *dbIdentifier == "") {
		return fmt.Errorf("-worker requires --web-url, --internal-secret, --workspace and --db-identifier")
	}
	// (session-probe validation removed while the feature is disabled — see the note above.)
	if (*guestUser == "") != (*guestPass == "") {
		return fmt.Errorf("--guest-user and --guest-pass must be set together")
	}
	// Off-node validation mirrors buildServer so a bad install fails at install time
	// (loud, immediate) rather than as a crash-loop at first service start.
	if *remoteExec && (!*cluster || *clusterName == "") {
		return fmt.Errorf("-remote-exec requires --cluster and --cluster-name (off-node exec targets the cluster by name; --cluster-seed-node is optional — omit to auto-pick an Up node)")
	}
	if (*nodeUser == "") != (*nodePass == "") {
		return fmt.Errorf("--node-user and --node-pass must be set together")
	}

	exePath, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve exe path: %w", err)
	}

	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect to service manager (run elevated): %w", err)
	}
	defer m.Disconnect()

	// Idempotent: tear down a prior install first.
	if s, err := m.OpenService(*svcName); err == nil {
		_, _ = s.Control(svc.Stop)
		_ = s.Delete()
		s.Close()
		time.Sleep(2 * time.Second)
	}

	display := *displayName
	if display == "" {
		display = serviceDisplay
	}
	cfg := mgr.Config{
		DisplayName: display,
		Description: serviceDesc,
		StartType:   mgr.StartAutomatic,
	}
	if *account != "" {
		cfg.ServiceStartName = *account
		cfg.Password = *password
	}
	// The "run" arg lands in the service ImagePath, so the SCM launches
	// `hyperv-remote-agent.exe run` → main() detects the service context.
	s, err := m.CreateService(*svcName, exePath, cfg, "run")
	if err != nil {
		return fmt.Errorf("create service: %w", err)
	}
	defer s.Close()

	// Per-service environment (secrets scoped to the service, not machine-wide).
	// AGENT_SERVICE_NAME lets the running process read back its own instance name
	// (log dir + svc.Run) when many cluster agents share this box.
	env := []string{
		"AGENT_SERVICE_NAME=" + *svcName,
		"AGENT_API_KEY=" + *apiKey,
		"AGENT_VHD_BASE_PATH=" + *vhdBase,
		"AGENT_TEMPLATE_BASE_PATH=" + *tmplBase,
		"AGENT_DEFAULT_SWITCH=" + *sw,
		"AGENT_BIND=" + *bind,
		fmt.Sprintf("AGENT_PORT=%d", *port),
	}
	if *tlsCert != "" {
		env = append(env, "AGENT_TLS_CERT="+*tlsCert)
	}
	if *tlsKey != "" {
		env = append(env, "AGENT_TLS_KEY="+*tlsKey)
	}
	if *cluster {
		env = append(env, "AGENT_CLUSTER_ENABLED=true")
	}
	if *clusterName != "" {
		env = append(env, "AGENT_CLUSTER_NAME="+*clusterName)
	}
	if *remoteExec {
		env = append(env, "AGENT_REMOTE_EXEC=true")
	}
	if *seedNode != "" {
		env = append(env, "AGENT_CLUSTER_SEED_NODE="+*seedNode)
	}
	if *nodeUser != "" {
		env = append(env, "AGENT_NODE_ADMIN_USER="+*nodeUser, "AGENT_NODE_ADMIN_PASS="+*nodePass)
	}
	if *allowInsecure {
		env = append(env, "AGENT_ALLOW_INSECURE=true")
	}
	if *guestUser != "" {
		env = append(env, "AGENT_GUEST_ADMIN_USER="+*guestUser, "AGENT_GUEST_ADMIN_PASS="+*guestPass)
	}
	if *adCleanup {
		env = append(env, "AGENT_AD_CLEANUP_ENABLED=true")
	}
	if *adUsers {
		env = append(env, "AGENT_AD_USERS_ENABLED=true")
	}
	if *worker {
		env = append(env,
			"AGENT_WORKER_ENABLED=true",
			"AGENT_WEB_URL="+*webURL,
			"AGENT_INTERNAL_SECRET="+*internalSecret,
			"AGENT_WORKSPACE="+*workerWorkspace,
			"AGENT_DB_IDENTIFIER="+*dbIdentifier,
		)
	}
	if *ingestURL != "" {
		env = append(env, "AGENT_INGEST_URL="+*ingestURL, "AGENT_INGEST_API_KEY="+*ingestKey)
	}
	if *sbConn != "" {
		env = append(env, "AGENT_SB_CONN="+*sbConn)
	}

	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services\`+*svcName, registry.SET_VALUE)
	if err != nil {
		return fmt.Errorf("open service registry key: %w", err)
	}
	defer key.Close()
	if err := key.SetStringsValue("Environment", env); err != nil {
		return fmt.Errorf("write service environment: %w", err)
	}

	// Restart on failure: 1s, 5s, then every 60s; reset the failure count daily.
	_ = s.SetRecoveryActions([]mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: 1 * time.Second},
		{Type: mgr.ServiceRestart, Delay: 5 * time.Second},
		{Type: mgr.ServiceRestart, Delay: 60 * time.Second},
	}, 86400)

	// Open the firewall for a network bind so the control plane / admin app can
	// reach the API (the SCM install doesn't touch the firewall). A loopback bind
	// needs nothing. Domain profile only — these are domain-joined cluster hosts.
	if !isLoopbackBind(*bind) {
		rule := fmt.Sprintf("DesktopArk Hyper-V Agent (%s) %d", *svcName, *port)
		_ = exec.Command("netsh", "advfirewall", "firewall", "delete", "rule", "name="+rule).Run()
		out, ferr := exec.Command("netsh", "advfirewall", "firewall", "add", "rule",
			"name="+rule, "dir=in", "action=allow", "protocol=TCP",
			fmt.Sprintf("localport=%d", *port), "profile=domain").CombinedOutput()
		if ferr != nil {
			logLine("warn", fmt.Sprintf("could not open firewall TCP %d: %v (%s)", *port, ferr, string(out)), nil)
		} else {
			logLine("info", fmt.Sprintf("opened firewall TCP %d (domain profile)", *port), nil)
		}
	}

	// Grant the run-as account "Log on as a service" — CreateService via the raw
	// SCM API does NOT grant it (only the Services GUI does), so the service would
	// otherwise fail to start with a logon failure. Idempotent + per-host, so each
	// install is self-contained (no manual secedit / GPO per cluster).
	if *account != "" {
		if err := grantServiceLogonRight(*account); err != nil {
			logLine("warn", fmt.Sprintf("could not grant log-on-as-service to %s: %v", *account, err), nil)
		} else {
			logLine("info", fmt.Sprintf("granted log-on-as-service to %s", *account), nil)
		}
	}

	if err := s.Start(); err != nil {
		return fmt.Errorf("start service (check config / account rights): %w", err)
	}

	logLine("info", fmt.Sprintf("service %q installed and started (exe=%s, bind=%s:%d)", *svcName, exePath, *bind, *port), nil)
	return nil
}

// uninstallService stops and removes ONE service instance. The on-disk exe is left
// in place. --service-name selects the instance (many cluster agents share this box);
// omitting it removes the legacy single-instance service.
func uninstallService(args []string) error {
	fs := flag.NewFlagSet("uninstall", flag.ContinueOnError)
	svcName := fs.String("service-name", serviceName, "Windows service name to remove")
	if err := fs.Parse(args); err != nil {
		return err
	}

	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect to service manager (run elevated): %w", err)
	}
	defer m.Disconnect()

	s, err := m.OpenService(*svcName)
	if err != nil {
		return fmt.Errorf("service %q is not installed: %w", *svcName, err)
	}
	defer s.Close()

	_, _ = s.Control(svc.Stop)
	time.Sleep(1 * time.Second)
	if err := s.Delete(); err != nil {
		return fmt.Errorf("delete service: %w", err)
	}
	logLine("info", fmt.Sprintf("service %q removed", *svcName), nil)
	return nil
}

// ── Grant SeServiceLogonRight via the LSA policy API ──
// CreateService doesn't grant "Log on as a service"; only the Services MMC does.
// We grant it at install time so the SCM can start the service as the account.

var (
	modadvapi32             = windows.NewLazySystemDLL("advapi32.dll")
	procLsaOpenPolicy       = modadvapi32.NewProc("LsaOpenPolicy")
	procLsaAddAccountRights = modadvapi32.NewProc("LsaAddAccountRights")
	procLsaClose            = modadvapi32.NewProc("LsaClose")
)

type lsaUnicodeString struct {
	Length        uint16
	MaximumLength uint16
	Buffer        *uint16
}

type lsaObjectAttributes struct {
	Length                   uint32
	RootDirectory            uintptr
	ObjectName               uintptr
	Attributes               uint32
	SecurityDescriptor       uintptr
	SecurityQualityOfService uintptr
}

const (
	policyCreateAccount = 0x00000010
	policyLookupNames   = 0x00000800
)

// grantServiceLogonRight gives `account` the SeServiceLogonRight privilege on the
// local machine. Idempotent — LsaAddAccountRights no-ops if it's already present.
func grantServiceLogonRight(account string) error {
	sid, _, _, err := windows.LookupSID("", account)
	if err != nil {
		return fmt.Errorf("lookup SID for %q: %w", account, err)
	}

	var attrs lsaObjectAttributes
	attrs.Length = uint32(unsafe.Sizeof(attrs))

	var policy windows.Handle
	if r, _, _ := procLsaOpenPolicy.Call(
		0, // local system
		uintptr(unsafe.Pointer(&attrs)),
		uintptr(policyCreateAccount|policyLookupNames),
		uintptr(unsafe.Pointer(&policy)),
	); r != 0 {
		return fmt.Errorf("LsaOpenPolicy: NTSTATUS %#x", r)
	}
	defer procLsaClose.Call(uintptr(policy))

	name, err := windows.UTF16FromString("SeServiceLogonRight")
	if err != nil {
		return err
	}
	right := lsaUnicodeString{
		Length:        uint16((len(name) - 1) * 2), // bytes, excluding the null
		MaximumLength: uint16(len(name) * 2),       // bytes, including the null
		Buffer:        &name[0],
	}

	if r, _, _ := procLsaAddAccountRights.Call(
		uintptr(policy),
		uintptr(unsafe.Pointer(sid)),
		uintptr(unsafe.Pointer(&right)),
		1, // one right
	); r != 0 {
		return fmt.Errorf("LsaAddAccountRights: NTSTATUS %#x", r)
	}
	return nil
}
