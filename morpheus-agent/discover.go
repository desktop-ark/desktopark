package main

import (
	"context"
	"fmt"
	"io"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"text/tabwriter"
)

// ════════════════════════════════════════════════════════════════════════════
// discover.go — `--discover` / `--snapshots <instanceId>`: READ-ONLY listings of what a
// pool needs (clouds, groups, clusters, hosts, networks, datastores, plans, images,
// instances) with their ids. One GET per resource — no loops, no writes.
//
// The structs decode ONLY safe display fields. Several of these objects carry credentials
// (clusters: servicePassword/serviceToken; servers: sshPassword/apiKey); those are never
// decoded, so they can't end up on screen or in a log.
// ════════════════════════════════════════════════════════════════════════════

type idName struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

type listMeta struct {
	Total flexInt `json:"total"`
}

// flexInt accepts a JSON number, a quoted number, or null (Morpheus meta fields vary).
type flexInt int64

func (f *flexInt) UnmarshalJSON(b []byte) error {
	s := strings.Trim(string(b), `"`)
	if s == "" || s == "null" {
		*f = 0
		return nil
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return fmt.Errorf("not an integer: %s", s)
	}
	*f = flexInt(n)
	return nil
}

// discoverSection renders one resource into tw and returns (rows shown, total reported).
type discoverSection struct {
	title string
	run   func(ctx context.Context, c *vmeClient, tw *tabwriter.Writer) (int, int64, error)
}

func runDiscover(ctx context.Context, c *vmeClient, w io.Writer) error {
	if err := printWhoami(ctx, c, w); err != nil {
		// Auth/whoami failing means nothing else will work either — stop here, loudly.
		return fmt.Errorf("whoami: %w", err)
	}

	sections := []discoverSection{
		{"CLOUDS (zones)", discoverClouds},
		{"GROUPS", discoverGroups},
		{"CLUSTERS", discoverClusters},
		{"HYPERVISOR HOSTS", discoverHosts},
		{"NETWORKS", discoverNetworks},
		{"IP POOLS", discoverIPPools},
		{"DATASTORES", discoverDatastores},
		{"SERVICE PLANS", discoverPlans},
		{"VIRTUAL IMAGES (User)", discoverImages("User")},
		{"VIRTUAL IMAGES (Synced)", discoverImages("Synced")},
		{"INSTANCES (VMs)", discoverInstances},
	}

	failed := 0
	for _, s := range sections {
		fmt.Fprintf(w, "\n== %s\n", s.title)
		tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
		rows, total, err := s.run(ctx, c, tw)
		tw.Flush()
		if err != nil {
			failed++
			fmt.Fprintf(w, "!! FAILED to list %s (details in the log)\n", s.title)
			logLine("error", "discover section failed", map[string]any{"section": s.title, "error": err.Error()})
			continue
		}
		logLine("info", "discover listed", map[string]any{"section": s.title, "rows": rows, "total": total})
		if total > int64(rows) {
			fmt.Fprintf(w, "!! TRUNCATED: showing %d of %d (raise DiscoverMaxRows)\n", rows, total)
		}
	}
	if failed > 0 {
		return fmt.Errorf("%d of %d discover sections failed", failed, len(sections))
	}
	return nil
}

// listQuery is the standard one-call list query (max=DiscoverMaxRows, sorted by name).
func listQuery(extra url.Values) url.Values {
	q := url.Values{"max": {strconv.Itoa(DiscoverMaxRows)}, "sort": {"name"}}
	for k, v := range extra {
		q[k] = v
	}
	return q
}

// shapeCheck fails LOUD when we decoded zero rows but the appliance says there are some —
// i.e. the response key differs from the spec on this VME version. Never print "(none)" then.
func shapeCheck(rows int, total int64) error {
	if rows == 0 && total > 0 {
		return fmt.Errorf("decoded 0 rows but appliance reports total=%d — response shape differs from the spec", total)
	}
	return nil
}

func printWhoami(ctx context.Context, c *vmeClient, w io.Writer) error {
	var r struct {
		User struct {
			ID       int64  `json:"id"`
			Username string `json:"username"`
			Roles    []struct {
				Authority string `json:"authority"`
				Name      string `json:"name"`
			} `json:"roles"`
		} `json:"user"`
		IsMasterAccount bool `json:"isMasterAccount"`
		Permissions     []struct {
			Code   string `json:"code"`
			Access string `json:"access"`
		} `json:"permissions"`
		Appliance struct {
			BuildVersion string `json:"buildVersion"`
		} `json:"appliance"`
	}
	if err := c.do(ctx, "GET", "/api/whoami", nil, nil, &r); err != nil {
		return err
	}
	roles := make([]string, 0, len(r.User.Roles))
	for _, ro := range r.User.Roles {
		roles = append(roles, clean(firstNonEmpty(ro.Authority, ro.Name)))
	}
	fmt.Fprintf(w, "== APPLIANCE / ACCOUNT\n")
	fmt.Fprintf(w, "build version : %s\n", clean(r.Appliance.BuildVersion))
	fmt.Fprintf(w, "logged in as  : %s (user id %d, master account: %t)\n", clean(r.User.Username), r.User.ID, r.IsMasterAccount)
	fmt.Fprintf(w, "roles         : %s\n", strings.Join(roles, ", "))

	granted := make([]string, 0, len(r.Permissions))
	for _, p := range r.Permissions {
		if p.Access != "" && p.Access != "none" {
			granted = append(granted, clean(p.Code)+"="+clean(p.Access))
		}
	}
	sort.Strings(granted)
	fmt.Fprintf(w, "permissions   : %d granted (of %d)\n", len(granted), len(r.Permissions))
	tw := tabwriter.NewWriter(w, 0, 0, 3, ' ', 0)
	for i, g := range granted {
		sep := "\t"
		if i%3 == 2 || i == len(granted)-1 {
			sep = "\n"
		}
		fmt.Fprint(tw, "  "+g+sep)
	}
	tw.Flush()
	logLine("info", "whoami ok", map[string]any{"user": r.User.Username, "permissionsGranted": len(granted), "build": r.Appliance.BuildVersion})
	return nil
}

func discoverClouds(ctx context.Context, c *vmeClient, tw *tabwriter.Writer) (int, int64, error) {
	var r struct {
		Zones []struct {
			idName
			ZoneType idName `json:"zoneType"`
			Status   string `json:"status"`
			Enabled  bool   `json:"enabled"`
		} `json:"zones"`
		Meta listMeta `json:"meta"`
	}
	if err := c.do(ctx, "GET", "/api/zones", listQuery(nil), nil, &r); err != nil {
		return 0, 0, err
	}
	fmt.Fprintln(tw, "ID\tNAME\tTYPE\tSTATUS\tENABLED")
	for _, z := range r.Zones {
		fmt.Fprintf(tw, "%d\t%s\t%s\t%s\t%t\n", z.ID, clean(z.Name), clean(z.ZoneType.Name), clean(z.Status), z.Enabled)
	}
	return len(r.Zones), int64(r.Meta.Total), shapeCheck(len(r.Zones), int64(r.Meta.Total))
}

func discoverGroups(ctx context.Context, c *vmeClient, tw *tabwriter.Writer) (int, int64, error) {
	var r struct {
		Groups []idName  `json:"groups"`
		Meta   listMeta `json:"meta"`
	}
	if err := c.do(ctx, "GET", "/api/groups", listQuery(nil), nil, &r); err != nil {
		return 0, 0, err
	}
	fmt.Fprintln(tw, "ID\tNAME")
	for _, g := range r.Groups {
		fmt.Fprintf(tw, "%d\t%s\n", g.ID, clean(g.Name))
	}
	return len(r.Groups), int64(r.Meta.Total), shapeCheck(len(r.Groups), int64(r.Meta.Total))
}

func discoverClusters(ctx context.Context, c *vmeClient, tw *tabwriter.Writer) (int, int64, error) {
	var r struct {
		Clusters []struct {
			idName
			Type   idName `json:"type"`
			Zone   idName `json:"zone"`
			Status string `json:"status"`
		} `json:"clusters"`
		Meta listMeta `json:"meta"`
	}
	if err := c.do(ctx, "GET", "/api/clusters", listQuery(nil), nil, &r); err != nil {
		return 0, 0, err
	}
	fmt.Fprintln(tw, "ID\tNAME\tTYPE\tCLOUD\tSTATUS")
	for _, cl := range r.Clusters {
		fmt.Fprintf(tw, "%d\t%s\t%s\t%s\t%s\n", cl.ID, clean(cl.Name), clean(cl.Type.Name), clean(cl.Zone.Name), clean(cl.Status))
	}
	return len(r.Clusters), int64(r.Meta.Total), shapeCheck(len(r.Clusters), int64(r.Meta.Total))
}

func discoverHosts(ctx context.Context, c *vmeClient, tw *tabwriter.Writer) (int, int64, error) {
	var r struct {
		Servers []struct {
			idName
			InternalIP string `json:"internalIp"`
			PowerState string `json:"powerState"`
			Status     string `json:"status"`
			Zone       idName `json:"zone"`
		} `json:"servers"`
		Meta listMeta `json:"meta"`
	}
	if err := c.do(ctx, "GET", "/api/servers", listQuery(url.Values{"vmHypervisor": {"true"}}), nil, &r); err != nil {
		return 0, 0, err
	}
	fmt.Fprintln(tw, "ID\tNAME\tIP\tPOWER\tSTATUS\tCLOUD")
	for _, s := range r.Servers {
		fmt.Fprintf(tw, "%d\t%s\t%s\t%s\t%s\t%s\n", s.ID, clean(s.Name), clean(s.InternalIP), clean(s.PowerState), clean(s.Status), clean(s.Zone.Name))
	}
	return len(r.Servers), int64(r.Meta.Total), shapeCheck(len(r.Servers), int64(r.Meta.Total))
}

func discoverNetworks(ctx context.Context, c *vmeClient, tw *tabwriter.Writer) (int, int64, error) {
	var r struct {
		Networks []struct {
			idName
			CIDR         string `json:"cidr"`
			VlanID       *int64 `json:"vlanId"`
			DhcpServer   bool   `json:"dhcpServer"`
			Gateway      string `json:"gateway"`
			Netmask      string `json:"netmask"`
			DNSPrimary   string `json:"dnsPrimary"`
			DNSSecondary string `json:"dnsSecondary"`
			Pool         idName `json:"pool"`
			Zone         idName `json:"zone"`
		} `json:"networks"`
		Meta listMeta `json:"meta"`
	}
	if err := c.do(ctx, "GET", "/api/networks", listQuery(nil), nil, &r); err != nil {
		return 0, 0, err
	}
	fmt.Fprintln(tw, "ID\tNAME\tCIDR\tVLAN\tDHCP\tGATEWAY\tNETMASK\tDNS\tIP POOL\tCLOUD")
	for _, n := range r.Networks {
		vlan := "-"
		if n.VlanID != nil {
			vlan = strconv.FormatInt(*n.VlanID, 10)
		}
		dns := strings.Trim(clean(n.DNSPrimary)+","+clean(n.DNSSecondary), ",")
		fmt.Fprintf(tw, "%d\t%s\t%s\t%s\t%t\t%s\t%s\t%s\t%s\t%s\n", n.ID, clean(n.Name), dash(clean(n.CIDR)), vlan, n.DhcpServer,
			dash(clean(n.Gateway)), dash(clean(n.Netmask)), dash(dns), dash(clean(n.Pool.Name)), clean(n.Zone.Name))
	}
	return len(r.Networks), int64(r.Meta.Total), shapeCheck(len(r.Networks), int64(r.Meta.Total))
}

func discoverIPPools(ctx context.Context, c *vmeClient, tw *tabwriter.Writer) (int, int64, error) {
	var r struct {
		NetworkPools []struct {
			idName
			Type       idName   `json:"type"`
			Gateway    string   `json:"gateway"`
			Netmask    string   `json:"netmask"`
			DNSServers []string `json:"dnsServers"`
			IPCount    int64    `json:"ipCount"`
			FreeCount  int64    `json:"freeCount"`
			IPRanges   []struct {
				StartAddress string `json:"startAddress"`
				EndAddress   string `json:"endAddress"`
			} `json:"ipRanges"`
		} `json:"networkPools"`
		Meta listMeta `json:"meta"`
	}
	if err := c.do(ctx, "GET", "/api/networks/pools", listQuery(nil), nil, &r); err != nil {
		return 0, 0, err
	}
	fmt.Fprintln(tw, "ID\tNAME\tTYPE\tRANGES\tGATEWAY\tNETMASK\tDNS\tFREE/TOTAL")
	for _, p := range r.NetworkPools {
		ranges := make([]string, 0, len(p.IPRanges))
		for _, rg := range p.IPRanges {
			ranges = append(ranges, clean(rg.StartAddress)+"-"+clean(rg.EndAddress))
		}
		dns := make([]string, 0, len(p.DNSServers))
		for _, d := range p.DNSServers {
			dns = append(dns, clean(d))
		}
		fmt.Fprintf(tw, "%d\t%s\t%s\t%s\t%s\t%s\t%s\t%d/%d\n", p.ID, clean(p.Name), clean(p.Type.Name), dash(strings.Join(ranges, ",")),
			dash(clean(p.Gateway)), dash(clean(p.Netmask)), dash(strings.Join(dns, ",")), p.FreeCount, p.IPCount)
	}
	return len(r.NetworkPools), int64(r.Meta.Total), shapeCheck(len(r.NetworkPools), int64(r.Meta.Total))
}

func discoverDatastores(ctx context.Context, c *vmeClient, tw *tabwriter.Writer) (int, int64, error) {
	var r struct {
		Datastores []struct {
			idName
			Type      string `json:"type"`
			FreeSpace int64  `json:"freeSpace"`
			Online    bool   `json:"online"`
			Active    bool   `json:"active"`
			Zone      idName `json:"zone"`
		} `json:"datastores"`
		Meta listMeta `json:"meta"`
	}
	if err := c.do(ctx, "GET", "/api/data-stores", listQuery(nil), nil, &r); err != nil {
		return 0, 0, err
	}
	fmt.Fprintln(tw, "ID\tNAME\tTYPE\tFREE\tONLINE\tACTIVE\tCLOUD")
	for _, d := range r.Datastores {
		fmt.Fprintf(tw, "%d\t%s\t%s\t%s\t%t\t%t\t%s\n", d.ID, clean(d.Name), clean(d.Type), gib(d.FreeSpace), d.Online, d.Active, clean(d.Zone.Name))
	}
	return len(r.Datastores), int64(r.Meta.Total), shapeCheck(len(r.Datastores), int64(r.Meta.Total))
}

func discoverPlans(ctx context.Context, c *vmeClient, tw *tabwriter.Writer) (int, int64, error) {
	var r struct {
		ServicePlans []struct {
			idName
			MaxCores      int64  `json:"maxCores"`
			MaxMemory     int64  `json:"maxMemory"`
			Active        bool   `json:"active"`
			ProvisionType idName `json:"provisionType"`
		} `json:"servicePlans"`
		Meta listMeta `json:"meta"`
	}
	if err := c.do(ctx, "GET", "/api/service-plans", listQuery(nil), nil, &r); err != nil {
		return 0, 0, err
	}
	fmt.Fprintln(tw, "ID\tNAME\tCORES\tMEMORY\tACTIVE\tPROVISION TYPE")
	for _, p := range r.ServicePlans {
		fmt.Fprintf(tw, "%d\t%s\t%d\t%s\t%t\t%s\n", p.ID, clean(p.Name), p.MaxCores, gib(p.MaxMemory), p.Active, clean(p.ProvisionType.Name))
	}
	return len(r.ServicePlans), int64(r.Meta.Total), shapeCheck(len(r.ServicePlans), int64(r.Meta.Total))
}

func discoverImages(filterType string) func(context.Context, *vmeClient, *tabwriter.Writer) (int, int64, error) {
	return func(ctx context.Context, c *vmeClient, tw *tabwriter.Writer) (int, int64, error) {
		var r struct {
			VirtualImages []struct {
				idName
				ImageType    string `json:"imageType"`
				OsType       idName `json:"osType"`
				IsSysprep    bool   `json:"isSysprep"`
				IsCloudInit  bool   `json:"isCloudInit"`
				InstallAgent bool   `json:"installAgent"`
			} `json:"virtualImages"`
			Meta listMeta `json:"meta"`
		}
		if err := c.do(ctx, "GET", "/api/virtual-images", listQuery(url.Values{"filterType": {filterType}}), nil, &r); err != nil {
			return 0, 0, err
		}
		fmt.Fprintln(tw, "ID\tNAME\tTYPE\tOS\tSYSPREP\tCLOUD-INIT\tINSTALL-AGENT")
		for _, im := range r.VirtualImages {
			fmt.Fprintf(tw, "%d\t%s\t%s\t%s\t%t\t%t\t%t\n", im.ID, clean(im.Name), clean(im.ImageType), clean(im.OsType.Name), im.IsSysprep, im.IsCloudInit, im.InstallAgent)
		}
		return len(r.VirtualImages), int64(r.Meta.Total), shapeCheck(len(r.VirtualImages), int64(r.Meta.Total))
	}
}

func discoverInstances(ctx context.Context, c *vmeClient, tw *tabwriter.Writer) (int, int64, error) {
	var r struct {
		Instances []struct {
			idName
			Status         string `json:"status"`
			Cloud          idName `json:"cloud"`
			Group          idName `json:"group"`
			Plan           idName `json:"plan"`
			Layout         idName `json:"layout"`
			MaxCores       int64  `json:"maxCores"`
			MaxMemory      int64  `json:"maxMemory"`
			ConnectionInfo []struct {
				IP string `json:"ip"`
			} `json:"connectionInfo"`
			Interfaces []struct {
				Network idName `json:"network"`
				IPMode  string `json:"ipMode"`
			} `json:"interfaces"`
		} `json:"instances"`
		Meta listMeta `json:"meta"`
	}
	if err := c.do(ctx, "GET", "/api/instances", listQuery(url.Values{"details": {"false"}}), nil, &r); err != nil {
		return 0, 0, err
	}
	fmt.Fprintln(tw, "ID\tNAME\tSTATUS\tCLOUD\tGROUP\tPLAN\tLAYOUT\tCPU\tMEM\tIP\tNETWORK\tIP MODE")
	for _, in := range r.Instances {
		ip := "-"
		if len(in.ConnectionInfo) > 0 && in.ConnectionInfo[0].IP != "" {
			ip = in.ConnectionInfo[0].IP
		}
		netName, ipMode := "-", "-"
		if len(in.Interfaces) > 0 {
			netName, ipMode = dash(clean(in.Interfaces[0].Network.Name)), dash(clean(in.Interfaces[0].IPMode))
		}
		fmt.Fprintf(tw, "%d\t%s\t%s\t%s\t%s\t%s\t%s\t%d\t%s\t%s\t%s\t%s\n", in.ID, clean(in.Name), clean(in.Status), clean(in.Cloud.Name),
			clean(in.Group.Name), clean(in.Plan.Name), clean(in.Layout.Name), in.MaxCores, gib(in.MaxMemory), clean(ip), netName, ipMode)
	}
	return len(r.Instances), int64(r.Meta.Total), shapeCheck(len(r.Instances), int64(r.Meta.Total))
}

// runSnapshots lists one instance's snapshots — the linked-clone source for a golden image.
func runSnapshots(ctx context.Context, c *vmeClient, w io.Writer, instanceID int64) error {
	var r struct {
		Snapshots []struct {
			idName
			Status          string `json:"status"`
			SnapshotType    string `json:"snapshotType"`
			DateCreated     string `json:"dateCreated"`
			CurrentlyActive bool   `json:"currentlyActive"`
		} `json:"snapshots"`
	}
	path := "/api/instances/" + strconv.FormatInt(instanceID, 10) + "/snapshots"
	if err := c.do(ctx, "GET", path, nil, nil, &r); err != nil {
		return err
	}
	fmt.Fprintf(w, "== SNAPSHOTS of instance %d\n", instanceID)
	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tNAME\tSTATUS\tTYPE\tCREATED\tACTIVE")
	for _, s := range r.Snapshots {
		fmt.Fprintf(tw, "%d\t%s\t%s\t%s\t%s\t%t\n", s.ID, clean(s.Name), clean(s.Status), clean(s.SnapshotType), clean(s.DateCreated), s.CurrentlyActive)
	}
	tw.Flush()
	logLine("info", "snapshots listed", map[string]any{"instance": instanceID, "rows": len(r.Snapshots)})
	return nil
}

// ── formatting helpers ──

// clean strips control characters so an appliance-supplied name can't inject terminal
// escape sequences or break the table layout.
func clean(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r < 0xa0) {
			return -1
		}
		return r
	}, s)
}

func gib(bytes int64) string {
	if bytes <= 0 {
		return "-"
	}
	return strconv.FormatFloat(float64(bytes)/(1<<30), 'f', 1, 64) + " GiB"
}

func dash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}
