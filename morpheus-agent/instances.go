package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// ════════════════════════════════════════════════════════════════════════════
// instances.go — typed VME instance calls the worker uses: read, list (inventory),
// find-by-name, provision, delete, start/stop, plus the state predicates and the bounded
// poll helper. All HTTP goes through vmeClient.do (auth, TLS pin, size cap, [API CALL] log).
//
// UNTESTED against a live appliance: the provision body is the shape a manual deploy
// proved works (POST /api/instances, instanceType "mvm"); the delete/power endpoints are
// from the Morpheus API reference. See the VERIFY notes.
// ════════════════════════════════════════════════════════════════════════════

// instanceTypeCode is the VME/HVM virtual-machine instance type the proven deploy used.
const instanceTypeCode = "mvm"

// errInstanceNotFound: the appliance answered 404 for this instance id.
var errInstanceNotFound = errors.New("instance not found")

// errPollTimeout: a state wait hit its ceiling.
var errPollTimeout = errors.New("timed out waiting for the instance")

// vmeInstance decodes ONLY the display/state fields we need (no config blobs, no secrets).
type vmeInstance struct {
	ID             int64  `json:"id"`
	Name           string `json:"name"`
	Status         string `json:"status"`
	MaxCores       int64  `json:"maxCores"`
	MaxMemory      int64  `json:"maxMemory"` // bytes
	DateCreated    string `json:"dateCreated"`
	ConnectionInfo []struct {
		IP string `json:"ip"`
	} `json:"connectionInfo"`
}

func (in vmeInstance) primaryIP() string {
	for _, ci := range in.ConnectionInfo {
		if ip := strings.TrimSpace(ci.IP); ip != "" {
			return ip
		}
	}
	return ""
}

func isNotFound(err error) bool {
	var ae *apiError
	return errors.As(err, &ae) && ae.status == http.StatusNotFound
}

// ── State predicates. The API reference (reference/getinstance) enumerates instance.status
// as: running, provisioning, failed, stopped, warning, denied, cancelled, pendingRemoval,
// removing, suspended, unknown. ──

// isRunningStatus: "warning" means the instance provisioned and is up but Morpheus flagged a
// non-fatal step (e.g. an agent/script it couldn't run) — the VM itself is usable.
func isRunningStatus(s string) bool {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "running", "warning":
		return true
	}
	return false
}

func isStoppedStatus(s string) bool {
	return strings.EqualFold(strings.TrimSpace(s), "stopped")
}

func isFailedStatus(s string) bool {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "failed", "denied", "cancelled", "canceled":
		return true
	}
	return false
}

// ── Reads ──

// getInstance reads one instance. 404 → errInstanceNotFound. A 200 without an `instance`
// object is a shape error, NEVER "not found" — a delete treats not-found as success.
func (c *vmeClient) getInstance(ctx context.Context, id int64) (vmeInstance, error) {
	var r struct {
		Instance *vmeInstance `json:"instance"`
	}
	err := c.do(ctx, http.MethodGet, "/api/instances/"+strconv.FormatInt(id, 10), nil, nil, &r)
	if isNotFound(err) {
		return vmeInstance{}, errInstanceNotFound
	}
	if err != nil {
		return vmeInstance{}, err
	}
	if r.Instance == nil || r.Instance.ID != id {
		return vmeInstance{}, fmt.Errorf("GET instance %d: response has no matching `instance` object (API shape differs)", id)
	}
	return *r.Instance, nil
}

// listInstances is ONE GET of up to max instances. When the appliance reports more than we
// decoded it FAILS LOUD: callers treat the list as complete (the snapshot is ground truth
// for the control plane; the name check must not miss a duplicate).
func (c *vmeClient) listInstances(ctx context.Context, filter url.Values, max int) ([]vmeInstance, error) {
	q := url.Values{"max": {strconv.Itoa(max)}, "details": {"false"}}
	for k, v := range filter {
		q[k] = v
	}
	var r struct {
		Instances []vmeInstance `json:"instances"`
		Meta      listMeta      `json:"meta"`
	}
	if err := c.do(ctx, http.MethodGet, "/api/instances", q, nil, &r); err != nil {
		return nil, err
	}
	total := int64(r.Meta.Total)
	logLine("info", "instances listed", map[string]any{"rows": len(r.Instances), "total": total, "filtered": len(filter) > 0})
	if err := shapeCheck(len(r.Instances), total); err != nil {
		return nil, err
	}
	if total > int64(len(r.Instances)) {
		return nil, fmt.Errorf("appliance reports %d instances but one read returned %d — refusing an incomplete list (raise SnapshotMaxInstances / NameCheckMaxRows)", total, len(r.Instances))
	}
	return r.Instances, nil
}

// findInstancesByName returns every instance whose name equals `name` (case-insensitive).
// The `name` query filter narrows the read; the exact match is re-checked here so a looser
// server-side filter can't produce a false "exists".
// The `name` filter is documented (reference/listinstances: "Filter by name"; `phrase` is
// the partial-match one). Exactness isn't stated, hence the re-check; if a version ignored
// the filter, listInstances fails loud on a large estate rather than missing a duplicate.
func (c *vmeClient) findInstancesByName(ctx context.Context, name string) ([]vmeInstance, error) {
	list, err := c.listInstances(ctx, url.Values{"name": {name}}, NameCheckMaxRows)
	if err != nil {
		return nil, err
	}
	out := make([]vmeInstance, 0, 1)
	for _, in := range list {
		if strings.EqualFold(strings.TrimSpace(in.Name), name) {
			out = append(out, in)
		}
	}
	return out, nil
}

// ── Writes ──

// actionResponse is the common {"success":bool,"msg":"..."} envelope. Morpheus sometimes
// answers HTTP 200 with success:false for a logical refusal, so it is always checked.
type actionResponse struct {
	Success *bool          `json:"success"`
	Msg     string         `json:"msg"`
	Errors  map[string]any `json:"errors"`
}

func (r actionResponse) err(what string) error {
	if r.Success != nil && !*r.Success {
		keys := make([]string, 0, len(r.Errors))
		for k := range r.Errors {
			keys = append(keys, k)
		}
		return fmt.Errorf("%s refused by the appliance: %s (fields: %s)", what, r.Msg, strings.Join(keys, ","))
	}
	return nil
}

var numericID = regexp.MustCompile(`^[0-9]+$`)

// networkRef: VME addresses networks as "network-<id>" in networkInterfaces (the proven
// deploy used "network-2"). A bare number is the same network's numeric id, so it is
// prefixed — logged, so an admin sees what was sent.
func networkRef(id string) string {
	if numericID.MatchString(id) {
		logLine("info", "networkId is numeric — sending it as network-<id>", map[string]any{"networkId": id})
		return "network-" + id
	}
	return id
}

// provisionBody builds POST /api/instances in the shape the manual deploy proved works.
func provisionBody(r CreateDesktopRequest) map[string]any {
	instance := map[string]any{
		"name":         r.Name,
		"site":         map[string]any{"id": int64(r.SiteID)},
		"instanceType": map[string]any{"code": instanceTypeCode},
		"layout":       map[string]any{"id": int64(r.LayoutID)},
		"plan":         map[string]any{"id": int64(r.PlanID)},
	}
	config := map[string]any{
		"imageId":    int64(r.ImageID),
		"uefi":       r.UEFI,
		"secureBoot": r.SecureBoot,
		"tpm":        r.TPM,
		"noAgent":    true,  // no Morpheus agent in desktop images
		"createUser": false, // never create the appliance's default user on a desktop
	}
	if r.ResourcePoolID != nil && *r.ResourcePoolID != "" {
		config["resourcePoolId"] = string(*r.ResourcePoolID)
	}
	root := map[string]any{
		"id":          -1,
		"rootVolume":  true,
		"name":        "root",
		"size":        int64(r.RootVolumeGB),
		"datastoreId": int64(r.DatastoreID),
	}
	if r.StorageTypeID != nil {
		root["storageType"] = int64(*r.StorageTypeID)
	}
	body := map[string]any{
		"zoneId":   int64(r.ZoneID),
		"instance": instance,
		"plan":     map[string]any{"id": int64(r.PlanID)},
		"config":   config,
		"volumes":  []any{root},
		"networkInterfaces": []any{map[string]any{
			"primaryInterface": true,
			"network":          map[string]any{"id": networkRef(string(r.NetworkID))},
		}},
		"layoutSize": 1,
	}
	// Pool sizing overrides the plan only when set (the plan must allow custom sizing).
	if r.Cores > 0 || r.MemoryMB > 0 {
		spo := map[string]any{}
		if r.Cores > 0 {
			spo["maxCores"] = int64(r.Cores)
			spo["coresPerSocket"] = int64(r.Cores)
		}
		if r.MemoryMB > 0 {
			spo["maxMemory"] = int64(r.MemoryMB) * 1024 * 1024
		}
		body["servicePlanOptions"] = spo
	}
	return body
}

// provisionInstance submits the deploy and returns the new instance id. Provisioning
// continues asynchronously on the appliance; the caller waits for a terminal state.
func (c *vmeClient) provisionInstance(ctx context.Context, r CreateDesktopRequest) (int64, error) {
	var resp struct {
		actionResponse
		Instance *struct {
			ID   int64  `json:"id"`
			Name string `json:"name"`
		} `json:"instance"`
	}
	if err := c.do(ctx, http.MethodPost, "/api/instances", nil, provisionBody(r), &resp); err != nil {
		return 0, err
	}
	if err := resp.err("provision"); err != nil {
		return 0, err
	}
	if resp.Instance == nil || resp.Instance.ID <= 0 {
		return 0, fmt.Errorf("provision: appliance accepted the request but returned no instance id (API shape differs)")
	}
	return resp.Instance.ID, nil
}

// deleteInstance requests removal of the instance and its volumes.
// API reference (apidocs.morpheusdata.com/reference/deleteinstance): force and
// removeVolumes are "on"/"off" strings, both default "off". Removal is async; the
// instance passes through pendingRemoval/removing before reads return 404.
func (c *vmeClient) deleteInstance(ctx context.Context, id int64) error {
	q := url.Values{"force": {"on"}, "removeVolumes": {"on"}}
	var resp actionResponse
	if err := c.do(ctx, http.MethodDelete, "/api/instances/"+strconv.FormatInt(id, 10), q, nil, &resp); err != nil {
		return err
	}
	return resp.err("delete")
}

// instanceAction runs PUT /api/instances/{id}/{start|stop}. "forcestop" is the documented
// hard power-off: PUT .../stop?force=true (apidocs.morpheusdata.com/reference/stopinstance).
// The agent's Morpheus role needs instance power-control permission — a manual deploy hit
// HTTP 403 on start/stop with a role that could provision but not power.
func (c *vmeClient) instanceAction(ctx context.Context, id int64, action string) error {
	var path string
	var q url.Values
	switch action {
	case "start", "stop":
		path = action
	case "forcestop":
		path, q = "stop", url.Values{"force": {"true"}}
	default:
		return fmt.Errorf("unsupported instance action %q", action)
	}
	var resp actionResponse
	if err := c.do(ctx, http.MethodPut, "/api/instances/"+strconv.FormatInt(id, 10)+"/"+path, q, nil, &resp); err != nil {
		return err
	}
	return resp.err(action)
}

// pollUntil calls step every InstancePollInterval until it reports done, returns an error,
// the timeout passes (errPollTimeout) or ctx is cancelled. The calls are one instance read
// per interval, bounded by the timeout — a wait, not a fan-out.
func pollUntil(ctx context.Context, timeout time.Duration, step func() (bool, error)) error {
	deadline := time.Now().Add(timeout)
	for {
		done, err := step()
		if err != nil {
			return err
		}
		if done {
			return nil
		}
		if time.Now().After(deadline) {
			return errPollTimeout
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(InstancePollInterval):
		}
	}
}
