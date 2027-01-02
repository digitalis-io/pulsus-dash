package config

import (
	"errors"
	"fmt"
	"maps"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/pushlink"
)

var (
	slugPattern   = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)
	ident150      = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,150}$`)
	futureRoles   = []string{"api", "worker", "evaluator", "notifier", "ai"}
	logLevels     = []string{"debug", "info", "warn", "error"}
	logFormats    = []string{"json", "text"}
	errListen     = "must be host:port"
	errGrace      = "must be between 1s and 30s"
	errPoolMax    = "must be between 1 and 512"
	errLogLevel   = "must be one of debug, info, warn, error"
	errLogFormat  = "must be one of json, text"
	errPublicURL  = "must be an absolute http or https URL"
	errPublicRaw  = "must not contain credentials, a query or a fragment: links are made by adding a path to it"
	errPublicPath = "must not contain a path: the app is served only at the root of its address, so the links in messages would not open"
	errTenantCon  = "must be between 1 and 1024"
	errHTTP2Total = "must be between 6 and 64"
	errHTTP2Low   = "must be at least 1 and less than client.http2_in_flight"
	errLeaseRenew = "must be between 1s and 10s"
	errLeasePoll  = "must be between 500ms and 10s"
	errLeaseTTL   = "must be at least 3 × alerting.lease.renew and at least alerting.lease.renew + 5s"
	errLeaseTotal = "ttl + poll + 3s must not exceed 30s (the minimum rule interval)"
	errQueryTO    = "must be between 1s and 30s"
	errBurnBytes  = "must be between 64 MiB and 8 GiB"
	errBurnSeries = "must be between 1 and 10000"
	errWorkers    = "must be between 1 and 256"
	errDelivPoll  = "must be between 200ms and 10s"
	errHours      = "must be between 1h and 168h"
	errCIDR       = "must be a CIDR (for example 10.96.0.0/12)"
	errExcOrg     = "must be an organisation id (a uuid)"
	errExcRange   = "must lie inside 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, fc00::/7 or 127.0.0.0/8"
	errSelfEvery  = "must be between 15s and 10m"
	errEgressMode = "must be one of open, allowlist, deny"
	errAllowHost  = "must be a host name (or *.domain)"
	errWeakCreds  = "the PulsusDB password must be at least 8 characters and must not be a number" // #nosec G101 -- a message, not a credential
)

// validate checks every non-seed key (§3.3). Roles are checked by ValidateRoles when serve starts,
// after a --role override.
func (c *Config) validate() error {
	if !validListen(c.Server.Listen) {
		return &Error{Key: "server.listen", Msg: errListen}
	}
	if c.Server.AdminListen != "" && !validListen(c.Server.AdminListen) {
		return &Error{Key: "server.admin_listen", Msg: errListen}
	}
	if g := time.Duration(c.Server.ShutdownGrace); g < time.Second || g > 30*time.Second {
		return &Error{Key: "server.shutdown_grace", Msg: errGrace}
	}
	if c.Server.PublicURL != "" {
		if msg := checkPublicURL(c.Server.PublicURL); msg != "" {
			return &Error{Key: "server.public_url", Msg: msg}
		}
		c.Server.PublicURL = strings.TrimSuffix(c.Server.PublicURL, "/")
	}
	if _, _, err := c.TrustedProxies(); err != nil {
		return err
	}
	// The base of a push's compact link (#630): at most pushlink.MaxBase characters, whether or
	// not delivery runs. The message never holds the URL.
	if err := pushlink.CheckBase(c.Server.PublicURL); err != nil {
		return &Error{Key: "server.public_url", Msg: err.Error() + "; use a shorter URL that reaches this server"}
	}
	for _, r := range []struct {
		key string
		ref SecretRef
	}{{"postgres.app_url_ref", c.Postgres.AppURLRef}, {"postgres.owner_url_ref", c.Postgres.OwnerURLRef},
		{"postgres.maint_url_ref", c.Postgres.MaintURLRef}} {
		if r.ref == "" {
			continue
		}
		if err := r.ref.check(c.AllowInlineSecrets); err != nil {
			return &Error{Key: r.key, Msg: err.Error()}
		}
	}
	if c.Postgres.PoolMax < 1 || c.Postgres.PoolMax > 512 {
		return &Error{Key: "postgres.pool_max", Msg: errPoolMax}
	}
	if n := c.Pulsusdb.TenantConcurrency; n < 1 || n > 1024 {
		return &Error{Key: "pulsusdb.tenant_concurrency", Msg: errTenantCon}
	}
	if n := c.Pulsusdb.AlertingConcurrency; n < 1 || n > 1024 {
		return &Error{Key: "pulsusdb.alerting_concurrency", Msg: errTenantCon}
	}
	if n := c.Client.HTTP2InFlight; n < 6 || n > 64 {
		return &Error{Key: "client.http2_in_flight", Msg: errHTTP2Total}
	}
	if n := c.Client.HTTP2LowInFlight; n < 1 || n >= c.Client.HTTP2InFlight {
		return &Error{Key: "client.http2_low_in_flight", Msg: errHTTP2Low}
	}
	if err := c.Alerting.Lease.validate(c.AllowInlineSecrets); err != nil {
		return err
	}
	if err := c.KEK.validate(c.AllowInlineSecrets); err != nil {
		return err
	}
	if q := time.Duration(c.Alerting.Evaluator.QueryTimeout); q < time.Second || q > 30*time.Second {
		return &Error{Key: "alerting.evaluator.query_timeout", Msg: errQueryTO}
	}
	if b := c.Alerting.Evaluator.BurnBufferBytes; b < 64<<20 || b > 8<<30 {
		return &Error{Key: "alerting.evaluator.burn_buffer_bytes", Msg: errBurnBytes}
	}
	if n := c.Alerting.Evaluator.BurnMaxSeries; n < 1 || n > 10_000 {
		return &Error{Key: "alerting.evaluator.burn_max_series", Msg: errBurnSeries}
	}
	if err := c.validateDelivery(); err != nil {
		return err
	}
	if err := c.validateHeartbeat(); err != nil {
		return err
	}
	if err := c.validateSelfTelemetry(); err != nil {
		return err
	}
	if err := c.validateAuditCopy(); err != nil {
		return err
	}
	if !slices.Contains(logLevels, c.Log.Level) {
		return &Error{Key: "log.level", Msg: errLogLevel}
	}
	if !slices.Contains(logFormats, c.Log.Format) {
		return &Error{Key: "log.format", Msg: errLogFormat}
	}
	return nil
}

// validate checks the lease bounds of ADR-0073 §2, in the order of plan #568 §3.7.
func (l AlertingLease) validate(allowInline bool) error {
	renew, poll, ttl := time.Duration(l.Renew), time.Duration(l.Poll), time.Duration(l.TTL)
	if renew < time.Second || renew > 10*time.Second {
		return &Error{Key: "alerting.lease.renew", Msg: errLeaseRenew}
	}
	if poll < 500*time.Millisecond || poll > 10*time.Second {
		return &Error{Key: "alerting.lease.poll", Msg: errLeasePoll}
	}
	if l.DSNRef != "" {
		if err := l.DSNRef.check(allowInline); err != nil {
			return &Error{Key: "alerting.lease.dsn_ref", Msg: err.Error()}
		}
	}
	if ttl < 3*renew || ttl < renew+5*time.Second {
		return &Error{Key: "alerting.lease.ttl", Msg: errLeaseTTL}
	}
	if ttl+poll+3*time.Second > 30*time.Second {
		return &Error{Key: "alerting.lease.ttl", Msg: errLeaseTotal}
	}
	return nil
}

// checkPublicURL returns the message for an invalid server.public_url, or "". Messages never
// contain the URL.
func checkPublicURL(s string) string {
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errPublicURL
	}
	if u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || strings.Contains(s, "#") {
		return errPublicRaw
	}
	// A trailing "/" alone is trimmed; the app has no base path (#797).
	if u.Path != "" && u.Path != "/" || u.RawPath != "" {
		return errPublicPath
	}
	return ""
}

func validListen(s string) bool {
	_, port, err := net.SplitHostPort(s)
	if err != nil {
		return false
	}
	n, err := strconv.Atoi(port)
	return err == nil && n >= 0 && n <= 65535
}

// ValidateRoles checks the server roles (T06-003): this release runs exactly [all]. A named but
// unavailable role, or an unknown one, gets its own message; an empty or repeated list is refused.
func ValidateRoles(roles []string) error {
	if len(roles) == 0 {
		return errors.New(`no role given: only "all" is supported`)
	}
	for _, r := range roles {
		switch {
		case r == "all":
		case slices.Contains(futureRoles, r):
			return fmt.Errorf("role %q is not available in this release: only \"all\" is supported", r)
		default:
			return fmt.Errorf("unknown role %q (want all, api, worker, evaluator, notifier or ai)", r)
		}
	}
	if len(roles) != 1 {
		return fmt.Errorf(`roles must be exactly "all" in this release, not %q`, strings.Join(roles, ","))
	}
	return nil
}

// Require checks the keys a command needs. migrate needs only the owner reference: whether
// datasource.url is needed depends on install_state, which migrate reads under its lock.
func (c *Config) Require(cmd Command) error {
	switch cmd {
	case CommandServe:
		if c.Postgres.AppURLRef == "" {
			return &Error{Msg: "postgres.app_url_ref is required for serve"}
		}
	case CommandMigrate:
		if c.Postgres.OwnerURLRef == "" {
			return &Error{Msg: "postgres.owner_url_ref is required for migrate"}
		}
	case CommandUsers:
		if c.Postgres.OwnerURLRef == "" {
			return &Error{Msg: "postgres.owner_url_ref is required for " + string(cmd)}
		}
	case CommandSecretsRewrap, CommandSecretsRecover, CommandSecretsRetired:
		if c.Postgres.MaintURLRef == "" {
			return &Error{Msg: "postgres.maint_url_ref is required for " + string(cmd)}
		}
		if c.Postgres.AppURLRef == "" {
			return &Error{Msg: "postgres.app_url_ref is required for " + string(cmd)}
		}
		if c.KEK.Provider == "" {
			return &Error{Key: "kek.key_ref", Msg: "is required for " + string(cmd)}
		}
	case CommandSecretsCheck:
		if c.Postgres.MaintURLRef == "" {
			return &Error{Msg: "postgres.maint_url_ref is required for " + string(cmd)}
		}
	default:
		return &Error{Msg: fmt.Sprintf("unknown command %q (want serve or migrate)", string(cmd))}
	}
	return nil
}

// SeedSettings validates the seed keys (datasource.*, bootstrap.*) and returns them. migrate calls
// it under its lock only when install_state has no row; config check prints its error as a
// warning. The credentials reference is checked for syntax and stored as written; when it
// resolves in this process's environment, the password must also pass CheckCredentials.
func (c *Config) SeedSettings() (core.BootstrapSeed, error) {
	d, b := c.Datasource, c.Bootstrap
	if d.URL == "" {
		return core.BootstrapSeed{}, &Error{Msg: "datasource.url is required to seed the first organisation"}
	}
	if msg := checkDatasourceURL(d.URL, "datasource.credentials_ref"); msg != "" {
		return core.BootstrapSeed{}, &Error{Key: "datasource.url", Msg: msg}
	}
	if !slugPattern.MatchString(d.Slug) {
		return core.BootstrapSeed{}, &Error{Key: "datasource.slug", Msg: "must match " + slugPattern.String()}
	}
	if d.Database != "" && !ident150.MatchString(d.Database) {
		return core.BootstrapSeed{}, &Error{Key: "datasource.database", Msg: "must match " + ident150.String()}
	}
	if d.ScopeOrgID != "" && !ident150.MatchString(d.ScopeOrgID) {
		return core.BootstrapSeed{}, &Error{Key: "datasource.scope_org_id", Msg: "must match " + ident150.String()}
	}
	if d.CredentialsRef != "" {
		switch d.CredentialsRef.kind() {
		case refInline:
			return core.BootstrapSeed{}, &Error{Key: "datasource.credentials_ref",
				Msg: "an inline secret cannot be stored in the tenant binding; use env:NAME or file:PATH"}
		default:
			if err := d.CredentialsRef.check(false); err != nil {
				return core.BootstrapSeed{}, &Error{Key: "datasource.credentials_ref", Msg: err.Error()}
			}
		}
	}
	if err := c.CheckCredentials(); err != nil {
		return core.BootstrapSeed{}, err
	}
	if !slugPattern.MatchString(b.OrgSlug) {
		return core.BootstrapSeed{}, &Error{Key: "bootstrap.org_slug", Msg: "must match " + slugPattern.String()}
	}
	if n := utf8.RuneCountInString(b.OrgName); n < 1 || n > 200 {
		return core.BootstrapSeed{}, &Error{Key: "bootstrap.org_name", Msg: "must be 1 to 200 characters"}
	}
	return core.BootstrapSeed{OrgSlug: b.OrgSlug, OrgName: b.OrgName, SignIn: b.SignIn, Binding: core.BindingSeed{
		Slug: d.Slug, DatasourceURL: d.URL, Database: d.Database, ScopeOrgID: d.ScopeOrgID,
		CredentialsRef: string(d.CredentialsRef),
	}}, nil
}

// validateSelfTelemetry checks selftelemetry (T19-011, T19-020).
func (c *Config) validateSelfTelemetry() error {
	s := c.SelfTelemetry
	if s.URL != "" {
		if msg := checkDatasourceURL(s.URL, "selftelemetry.credentials_ref"); msg != "" {
			return &Error{Key: "selftelemetry.url", Msg: msg}
		}
	}
	for _, v := range []struct{ key, value string }{{"tenant", s.Tenant}, {"database", s.Database}, {"node", s.Node}} {
		if v.value != "" && !ident150.MatchString(v.value) {
			return &Error{Key: "selftelemetry." + v.key, Msg: "must match " + ident150.String()}
		}
	}
	if s.CredentialsRef != "" {
		if err := s.CredentialsRef.check(c.AllowInlineSecrets); err != nil {
			return &Error{Key: "selftelemetry.credentials_ref", Msg: err.Error()}
		}
	}
	if d := time.Duration(s.Profiles.Interval); d < 15*time.Second || d > 10*time.Minute {
		return &Error{Key: "selftelemetry.profiles.interval", Msg: errSelfEvery}
	}
	if s.Profiles.Enabled && s.URL == "" {
		return &Error{Key: "selftelemetry.profiles.enabled", Msg: "needs selftelemetry.url"}
	}
	return nil
}

// SelfCredentials resolves selftelemetry.credentials_ref when something of the server's own is sent: user:password, or
// "" without a reference. No error holds the value.
func (c *Config) SelfCredentials(src Sources) (string, error) {
	if !c.SelfTelemetry.Profiles.Enabled {
		return "", nil
	}
	return c.userPassword("selftelemetry.credentials_ref", c.SelfTelemetry.CredentialsRef, src)
}

// userPassword resolves a reference to user:password, "" without one. No error holds the value.
func (c *Config) userPassword(key string, ref SecretRef, src Sources) (string, error) {
	if ref == "" {
		return "", nil
	}
	v, err := c.ResolveRef(key, ref, src)
	if err != nil {
		return "", err
	}
	if user, _, ok := strings.Cut(v, ":"); !ok || user == "" {
		return "", &Error{Key: key, Msg: "must be user:password"}
	}
	return v, nil
}

// validateAuditCopy checks audit_copy (ENT-019).
func (c *Config) validateAuditCopy() error {
	a := c.AuditCopy
	if a.URL != "" {
		if msg := checkDatasourceURL(a.URL, "audit_copy.credentials_ref"); msg != "" {
			return &Error{Key: "audit_copy.url", Msg: msg}
		}
	}
	tenant := ""
	if a.Tenant != nil {
		tenant = *a.Tenant
	}
	for _, v := range []struct{ key, value string }{{"tenant", tenant}, {"database", a.Database}} {
		if v.value != "" && !ident150.MatchString(v.value) {
			return &Error{Key: "audit_copy." + v.key, Msg: "must match " + ident150.String()}
		}
	}
	if a.CredentialsRef != "" {
		if err := a.CredentialsRef.check(c.AllowInlineSecrets); err != nil {
			return &Error{Key: "audit_copy.credentials_ref", Msg: err.Error()}
		}
	}
	if d := time.Duration(a.MaxAge); d < time.Hour || d > 8760*time.Hour {
		return &Error{Key: "audit_copy.max_age", Msg: "must be between 1h and 8760h"}
	}
	if a.Enabled && a.URL == "" {
		return &Error{Key: "audit_copy.enabled", Msg: "needs audit_copy.url"}
	}
	if a.Enabled && a.Tenant == nil { // whoever may query it reads the log, so somebody has to say which one it is
		return &Error{Key: "audit_copy.tenant", Msg: "is required when audit_copy.enabled is true; \"\" sends no tenant"}
	}
	return nil
}

// AuditCopyCredentials resolves audit_copy.credentials_ref if the copy is on: user:password, or "" without a reference. No error holds the value.
func (c *Config) AuditCopyCredentials(src Sources) (string, error) {
	if !c.AuditCopy.Enabled {
		return "", nil
	}
	return c.userPassword("audit_copy.credentials_ref", c.AuditCopy.CredentialsRef, src)
}

// checkDatasourceURL returns the §3.3 message for an invalid PulsusDB URL, or "". Messages never
// contain the URL, which could carry a password.
func checkDatasourceURL(s, credentialsKey string) string {
	u, err := url.Parse(s)
	if err != nil {
		return "must be a valid URL"
	}
	switch {
	case u.Scheme != "http" && u.Scheme != "https":
		return "scheme must be http or https"
	case u.User != nil:
		return "must not contain credentials; use " + credentialsKey
	case u.Host == "":
		return "must have a host"
	case u.RawQuery != "" || u.ForceQuery || strings.Contains(s, "#"):
		return "must not have a query or fragment"
	}
	return ""
}

// CheckCredentials checks the PulsusDB credentials of datasource.credentials_ref when the
// reference resolves here (plan #62 §4.10): user:password with a non-empty user and a password
// core.WeakPassword accepts. An unset or unresolvable reference is not an error: migrate stores
// only the reference and serve resolves it. The message never contains the value.
func (c *Config) CheckCredentials() error {
	ref := c.Datasource.CredentialsRef
	if ref == "" || ref.kind() == refInline {
		return nil
	}
	v, err := ref.Resolve(c.src, false)
	if err != nil {
		return nil
	}
	user, pw, ok := strings.Cut(v, ":")
	if !ok || user == "" || core.WeakPassword(pw) {
		return &Error{Key: "datasource.credentials_ref", Msg: errWeakCreds}
	}
	return nil
}

// validateDelivery checks alerting.delivery and egress (#572, T18-021): the bounds, the CIDRs,
// and that each exception is a private, CGNAT, unique-local or loopback range that overlaps no
// cluster CIDR (those are never excepted).
func (c *Config) validateDelivery() error {
	d := c.Alerting.Delivery
	if d.Workers < 1 || d.Workers > 256 {
		return &Error{Key: "alerting.delivery.workers", Msg: errWorkers}
	}
	if p := time.Duration(d.Poll); p < 200*time.Millisecond || p > 10*time.Second {
		return &Error{Key: "alerting.delivery.poll", Msg: errDelivPoll}
	}
	for _, v := range []struct {
		key string
		d   Duration
	}{{"alerting.delivery.keep_done", d.KeepDone}, {"alerting.delivery.job_lifetime", d.JobLifetime}} {
		if h := time.Duration(v.d); h < time.Hour || h > 168*time.Hour {
			return &Error{Key: v.key, Msg: errHours}
		}
	}
	if err := validateHostLimits(d.HostLimits); err != nil {
		return err
	}
	var cluster []netip.Prefix
	for i, s := range d.Egress.ClusterCIDRs {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return &Error{Key: fmt.Sprintf("alerting.delivery.egress.cluster_cidrs[%d]", i), Msg: errCIDR}
		}
		cluster = append(cluster, p.Masked())
	}
	e := c.Egress
	if !slices.Contains([]string{egress.ModeOpen, egress.ModeAllowlist, egress.ModeDeny}, e.Mode) {
		return &Error{Key: "egress.mode", Msg: errEgressMode}
	}
	for i, h := range e.AllowHosts {
		if !hostPattern.MatchString(h) {
			return &Error{Key: fmt.Sprintf("egress.allow_hosts[%d]", i), Msg: errAllowHost}
		}
	}
	for i, x := range e.Exceptions {
		if _, err := uuid.Parse(x.Org); err != nil || len(x.Org) != 36 {
			return &Error{Key: fmt.Sprintf("egress.exceptions[%d].org", i), Msg: errExcOrg}
		}
		key := fmt.Sprintf("egress.exceptions[%d].cidr", i)
		p, err := netip.ParsePrefix(x.CIDR)
		if err != nil {
			return &Error{Key: key, Msg: errCIDR}
		}
		p = p.Masked()
		inside := false
		for _, parent := range egress.ExceptionParents {
			if parent.Bits() <= p.Bits() && parent.Contains(p.Addr()) {
				inside = true
			}
		}
		if !inside {
			return &Error{Key: key, Msg: errExcRange}
		}
		for j, cl := range cluster {
			if cl.Overlaps(p) {
				return &Error{Key: key, Msg: fmt.Sprintf("overlaps alerting.delivery.egress.cluster_cidrs[%d], which is never excepted", j)}
			}
		}
	}
	return nil
}

var hostPattern = regexp.MustCompile(`^(\*\.)?[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*$`)

// validateHeartbeat checks alerting.heartbeat (#645, T19 §4.6): each reference's syntax (inline per
// allow_inline_secrets), the token only with the URL, and delivery enabled (the heartbeat is a
// delivery, so it needs the dispatcher, the workers and a KEK).
func (c *Config) validateHeartbeat() error {
	h := c.Alerting.Heartbeat
	for _, r := range []struct {
		key string
		ref SecretRef
	}{{"alerting.heartbeat.receiver_url_ref", h.ReceiverURLRef}, {"alerting.heartbeat.receiver_token_ref", h.ReceiverTokenRef}} {
		if r.ref == "" {
			continue
		}
		if err := r.ref.check(c.AllowInlineSecrets); err != nil {
			return &Error{Key: r.key, Msg: err.Error()}
		}
	}
	if h.ReceiverTokenRef != "" && h.ReceiverURLRef == "" {
		return &Error{Msg: "alerting.heartbeat.receiver_token_ref requires receiver_url_ref"}
	}
	if h.ReceiverURLRef != "" && !c.Alerting.Delivery.Enabled {
		return &Error{Msg: "alerting.heartbeat requires alerting.delivery.enabled"}
	}
	return nil
}

// The host limits' bounds (#633 §3.3).
const (
	maxHostLimits   = 256
	maxHostCount    = 1000
	minHostInterval = time.Second
	maxHostInterval = time.Hour
)

// validateHostLimits checks alerting.delivery.host_limits (#633, T16-015): at most 256 hosts, each
// a lowercase LDH name of at most 253 characters without port or trailing dot, or an IP literal
// in its canonical form, with a count of 1–1000 per 1 s–1 h.
func validateHostLimits(hl map[string]HostLimit) error {
	if len(hl) > maxHostLimits {
		return &Error{Key: "alerting.delivery.host_limits", Msg: fmt.Sprintf("at most %d hosts", maxHostLimits)}
	}
	for _, host := range slices.Sorted(maps.Keys(hl)) {
		key := "alerting.delivery.host_limits." + host
		if !limitHost(host) {
			return &Error{Key: key, Msg: "must be a lowercase host name or IP address, without port or trailing dot"}
		}
		l := hl[host]
		if l.Count < 1 || l.Count > maxHostCount {
			return &Error{Key: key, Msg: fmt.Sprintf("count must be 1 to %d", maxHostCount)}
		}
		if d := time.Duration(l.Interval); d < minHostInterval || d > maxHostInterval {
			return &Error{Key: key, Msg: "interval must be 1s to 1h"}
		}
	}
	return nil
}

// limitHost reports whether h is a host limit's key: an IP literal as netip prints it (no zone),
// or a lowercase name of letters, digits and hyphens (labels of 1 to 63, no label starting or
// ending with a hyphen, at most 253 in all).
func limitHost(h string) bool {
	if a, err := netip.ParseAddr(h); err == nil {
		return a.Zone() == "" && a.String() == h
	}
	if h == "" || len(h) > 253 {
		return false
	}
	for _, l := range strings.Split(h, ".") {
		if l == "" || len(l) > 63 || l[0] == '-' || l[len(l)-1] == '-' {
			return false
		}
		for i := 0; i < len(l); i++ {
			if c := l[i]; (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '-' {
				return false
			}
		}
	}
	return true
}
