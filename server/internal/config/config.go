// Package config loads the BFF configuration (T06 §4.9, T06-019): defaults, then one YAML file,
// then PULSUS_DASH_* environment variables. Unknown keys and variables are errors. Secrets are
// given as references (T19-010) and resolved only by the command that needs them.
package config

import (
	"fmt"
	"net/netip"
	"strconv"
	"time"

	"github.com/google/uuid"
	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
)

// Config is the whole configuration.
type Config struct {
	Server             Server     `yaml:"server"`
	Postgres           Postgres   `yaml:"postgres"`
	Datasource         Datasource `yaml:"datasource"`
	Pulsusdb           PulsusDB   `yaml:"pulsusdb"`
	Bootstrap          Bootstrap  `yaml:"bootstrap"`
	Client             Client     `yaml:"client"`
	Alerting           Alerting   `yaml:"alerting"`
	KEK                KEK        `yaml:"kek"`
	Egress             Egress     `yaml:"egress"`
	Log                Log        `yaml:"log"`
	AllowInlineSecrets bool       `yaml:"allow_inline_secrets"`

	SelfTelemetry SelfTelemetry `yaml:"selftelemetry"`
	AuditCopy     AuditCopy     `yaml:"audit_copy"`

	// src is where the configuration was loaded from; SeedSettings and CheckCredentials resolve
	// the datasource credentials reference in it.
	src Sources
}

// PulsusDB holds the PulsusDB client settings (T06 §4.9).
type PulsusDB struct {
	// TenantConcurrency bounds the PulsusDB calls in flight per tenant binding (T06 §4.10).
	TenantConcurrency int32 `yaml:"tenant_concurrency"`
	// AlertingConcurrency bounds the alerting lane's calls in flight per tenant binding (T06 §4.10,
	// T16-010): rule ticks never queue behind board queries.
	AlertingConcurrency int32 `yaml:"alerting_concurrency"`
}

// Alerting holds the alerting settings (T06 §4.9).
type Alerting struct {
	Lease     AlertingLease     `yaml:"lease"`
	Evaluator AlertingEvaluator `yaml:"evaluator"`
	Delivery  AlertingDelivery  `yaml:"delivery"`
	Heartbeat AlertingHeartbeat `yaml:"heartbeat"`
}

// AlertingHeartbeat is the deployment heartbeat (#645, T19 §4.6): the receiver's URL and optional
// bearer token, as references. Only the alerting leader provisions the contact point from them;
// "" provisions nothing.
type AlertingHeartbeat struct {
	ReceiverURLRef   SecretRef `yaml:"receiver_url_ref"`
	ReceiverTokenRef SecretRef `yaml:"receiver_token_ref"`
}

// AlertingDelivery is the notification delivery engine (#572, docs/server/alert-delivery.md):
// the runs in flight per process, the claim poll, how long finished jobs are kept, a job's
// delivery lifetime, and the cluster CIDRs that no delivery may reach.
type AlertingDelivery struct {
	// Enabled runs the delivery worker and the dispatcher (#617): true needs a KEK
	// (CheckDeliveryKEK); false enqueues and sends nothing and leaves the outbox unconsumed.
	Enabled     bool           `yaml:"enabled"`
	Workers     int32          `yaml:"workers"`
	Poll        Duration       `yaml:"poll"`
	KeepDone    Duration       `yaml:"keep_done"`
	JobLifetime Duration       `yaml:"job_lifetime"`
	Egress      DeliveryEgress `yaml:"egress"`
	// HostLimits are the destination host limits (#633, T16-015): per organisation and host
	// (lowercase, no port), at most Count notifications per Interval. Empty by default.
	HostLimits map[string]HostLimit `yaml:"host_limits"`
}

// HostLimit is one destination host's limit: Count 1–1000 per Interval 1 s–1 h.
type HostLimit struct {
	Count    int      `yaml:"count"`
	Interval Duration `yaml:"interval"`
}

// DeliveryEgress are the cluster's own address ranges (pods, services, nodes): always denied to
// deliveries, never excepted (T18-021).
type DeliveryEgress struct {
	ClusterCIDRs []string `yaml:"cluster_cidrs"`
}

// Egress is the outbound policy of deliveries (T18-021, docs/server/egress.md): the mode, the
// allowlisted hosts (mode allowlist), whether plain http is allowed, whether an email integration
// may use SMTP without TLS (security none, #574), and per-organisation exceptions that open a
// private range to one organisation.
type Egress struct {
	Mode           string            `yaml:"mode"`
	AllowHosts     []string          `yaml:"allow_hosts"`
	AllowHTTP      bool              `yaml:"allow_http"`
	AllowPlainSMTP bool              `yaml:"allow_plain_smtp"`
	Exceptions     []EgressException `yaml:"exceptions"`
}

// EgressException opens CIDR (inside a private, CGNAT or loopback range) to organisation Org.
type EgressException struct {
	Org  string `yaml:"org"`
	CIDR string `yaml:"cidr"`
}

// AlertingEvaluator is the rule evaluator (#569): QueryTimeout bounds each rule's queries, with
// the rule's interval and 30 s (the deadline is the least of the three). BurnBufferBytes bounds
// the memory of the SLO burn buffers (64 MiB–8 GiB) and BurnMaxSeries is the most series one burn
// rule holds (1–10 000) (#684 §3.3).
type AlertingEvaluator struct {
	QueryTimeout    Duration `yaml:"query_timeout"`
	BurnBufferBytes int64    `yaml:"burn_buffer_bytes"`
	BurnMaxSeries   int      `yaml:"burn_max_series"`
}

// AlertingLease is the alerting leader lease (ADR-0073 §2): its TTL, renewal interval and
// candidate poll interval, and the reference to the URL of the lease connections, which must reach
// Postgres directly or through a session-mode pooler ("" = postgres.app_url_ref).
type AlertingLease struct {
	TTL    Duration  `yaml:"ttl"`
	Renew  Duration  `yaml:"renew"`
	Poll   Duration  `yaml:"poll"`
	DSNRef SecretRef `yaml:"dsn_ref"`
}

// Client holds settings the BFF hands to the browser in the bootstrap response.
type Client struct {
	// HTTP2InFlight bounds the board range requests in flight when the API answers over HTTP/2
	// or HTTP/3 (#554); HTTP/1.1 keeps the client's own 6.
	HTTP2InFlight int32 `yaml:"http2_in_flight"`
	// HTTP2LowInFlight bounds the non-interactive ones among them.
	HTTP2LowInFlight int32 `yaml:"http2_low_in_flight"`
}

// Server holds process settings.
type Server struct {
	Roles  []string `yaml:"roles"`
	Listen string   `yaml:"listen"`
	// AdminListen is the admin listener's address (T19-018): /metrics only; "" disables it.
	AdminListen   string   `yaml:"admin_listen"`
	ShutdownGrace Duration `yaml:"shutdown_grace"`
	// PublicURL is the externally visible base URL for the start-up self-check (T19-002); ""
	// disables the check.
	PublicURL string `yaml:"public_url"`
	// TrustedProxies are the CIDRs of the reverse proxies whose X-Forwarded-For is believed (#60). Nil is "not
	// set", and then nobody can sign in; an empty list says that no proxy is in front.
	TrustedProxies []string `yaml:"trusted_proxies"`
}

// Postgres holds the database references.
type Postgres struct {
	AppURLRef   SecretRef `yaml:"app_url_ref"`
	OwnerURLRef SecretRef `yaml:"owner_url_ref"`
	// MaintURLRef connects as pulsus_maint (BYPASSRLS). Only the secrets commands read it (#603);
	// serve and migrate never do.
	MaintURLRef SecretRef `yaml:"maint_url_ref"`
	PoolMax     int32     `yaml:"pool_max"`
}

// Datasource is the seed of the first tenant binding. Its values are checked only by
// SeedSettings, and read only when migrate seeds an empty database; afterwards the binding in
// Postgres is authoritative.
type Datasource struct {
	URL            string    `yaml:"url"`
	Slug           string    `yaml:"slug"`
	Database       string    `yaml:"database"`
	ScopeOrgID     string    `yaml:"scope_org_id"`
	CredentialsRef SecretRef `yaml:"credentials_ref"`
}

// Bootstrap is the seed of the first organisation (checked and read like Datasource).
type Bootstrap struct {
	OrgSlug string `yaml:"org_slug"`
	OrgName string `yaml:"org_name"`
	// SignIn is whether a new installation starts with sign-in required (#60). An existing one is never changed by it.
	SignIn bool `yaml:"sign_in"`
}

// Log configures the structured logger.
type Log struct {
	Level  string `yaml:"level"`
	Format string `yaml:"format"`
}

// SelfTelemetry is what the server tells of itself to a PulsusDB (T19-011): where it goes, and what.
type SelfTelemetry struct {
	URL            string    `yaml:"url"`
	Tenant         string    `yaml:"tenant"`
	Database       string    `yaml:"database"`
	CredentialsRef SecretRef `yaml:"credentials_ref"`
	// Node names this process beside the others; "" is the machine's name.
	Node     string       `yaml:"node"`
	Profiles SelfProfiles `yaml:"profiles"`
}

// SelfProfiles are the server's own profiles (T19-020): off unless Enabled, one round each Interval.
type SelfProfiles struct {
	Enabled  bool     `yaml:"enabled"`
	Interval Duration `yaml:"interval"`
}

// AuditCopy is where a copy of the audit log goes, if it is Enabled (ENT-019, T19-011): a PulsusDB, as a rule the one with the other logs.
type AuditCopy struct {
	Enabled        bool      `yaml:"enabled"`
	URL            string    `yaml:"url"`
	Tenant         *string   `yaml:"tenant"` // nil: nobody said, which Enabled refuses; "" sends none
	Database       string    `yaml:"database"`
	CredentialsRef SecretRef `yaml:"credentials_ref"`
	MaxAge         Duration  `yaml:"max_age"`
}

// Duration is a time.Duration written as a Go duration string ("15s"), in YAML and in env.
type Duration time.Duration

// UnmarshalYAML parses a duration string.
func (d *Duration) UnmarshalYAML(n *yaml.Node) error {
	v, err := time.ParseDuration(n.Value)
	if err != nil {
		return fmt.Errorf("line %d: cannot parse %s as a duration", n.Line, strconv.Quote(n.Value))
	}
	*d = Duration(v)
	return nil
}

// SecretRef is a reference to a secret: env:NAME, file:/absolute/path, or (refused unless
// allow_inline_secrets) a literal value.
type SecretRef string

// Sources are the inputs of Load and Resolve. ConfigPath "" means no file; ReadFile nil means the
// operating system's files.
type Sources struct {
	ConfigPath string
	Environ    []string
	ReadFile   func(string) ([]byte, error)
}

// Command names a command whose required keys Require checks.
type Command string

// The commands with required keys.
const (
	CommandServe          Command = "serve"
	CommandMigrate        Command = "migrate"
	CommandSecretsRewrap  Command = "secrets rewrap"
	CommandSecretsCheck   Command = "secrets check"
	CommandSecretsRecover Command = "secrets recover"
	// CommandSecretsRetired is secrets check with --retired-kek: it also needs the app URL.
	CommandSecretsRetired Command = "secrets check --retired-kek"
	// CommandUsers is every users command and sign-in status (#60).
	CommandUsers Command = "users and sign-in"
)

// Error is a configuration error: "config: <Key>: <Msg>", or "config: <Msg>" without a key, with
// " (line N)" when the YAML line is known. No message contains a secret value.
type Error struct {
	Key  string
	Line int
	Msg  string
}

func (e *Error) Error() string {
	s := "config: "
	if e.Key != "" {
		s += e.Key + ": "
	}
	s += e.Msg
	if e.Line > 0 {
		s += fmt.Sprintf(" (line %d)", e.Line)
	}
	return s
}

// ClientVars are PULSUS_DASH_* variables read by the client tooling, accepted and ignored here.
var ClientVars = []string{"PULSUS_DASH_DEV_BFF"}

// defaults returns the configuration before any file or variable is applied (§3.3).
func defaults() *Config {
	return &Config{
		Server:     Server{Roles: []string{"all"}, Listen: "0.0.0.0:8080", AdminListen: "127.0.0.1:9090", ShutdownGrace: Duration(15 * time.Second)},
		Postgres:   Postgres{PoolMax: 32},
		Datasource: Datasource{Slug: "default"},
		Pulsusdb:   PulsusDB{TenantConcurrency: 16, AlertingConcurrency: 32},
		Bootstrap:  Bootstrap{OrgSlug: "default", OrgName: "Default organisation", SignIn: true},
		Client:     Client{HTTP2InFlight: 16, HTTP2LowInFlight: 10},
		Alerting: Alerting{Lease: AlertingLease{TTL: Duration(15 * time.Second), Renew: Duration(5 * time.Second),
			Poll: Duration(2 * time.Second)}, Evaluator: AlertingEvaluator{QueryTimeout: Duration(30 * time.Second),
			BurnBufferBytes: 512 << 20, BurnMaxSeries: 1000},
			Delivery: AlertingDelivery{Enabled: true, Workers: 16, Poll: Duration(time.Second), KeepDone: Duration(24 * time.Hour),
				JobLifetime: Duration(24 * time.Hour)}},
		Egress: Egress{Mode: egress.ModeOpen},
		Log:    Log{Level: "info", Format: "json"},

		SelfTelemetry: SelfTelemetry{Tenant: "pulsus-dash-self", Profiles: SelfProfiles{Interval: Duration(time.Minute)}},
		AuditCopy:     AuditCopy{MaxAge: Duration(7 * 24 * time.Hour)},
	}
}

// TrustedProxies returns server.trusted_proxies, and whether it is set.
func (c *Config) TrustedProxies() ([]netip.Prefix, bool, error) {
	var out []netip.Prefix
	for i, s := range c.Server.TrustedProxies {
		p, err := netip.ParsePrefix(s)
		if err != nil || p.Addr().Is4In6() {
			return nil, false, &Error{Key: fmt.Sprintf("server.trusted_proxies[%d]", i), Msg: errCIDR}
		}
		out = append(out, p.Masked())
	}
	return out, c.Server.TrustedProxies != nil, nil
}

// EgressPolicy returns the egress policy the configuration describes (validated by Load).
func (c *Config) EgressPolicy() (egress.Policy, error) {
	p := egress.Policy{Mode: c.Egress.Mode, AllowHosts: c.Egress.AllowHosts, AllowHTTP: c.Egress.AllowHTTP}
	for i, s := range c.Alerting.Delivery.Egress.ClusterCIDRs {
		pf, err := netip.ParsePrefix(s)
		if err != nil {
			return egress.Policy{}, &Error{Key: fmt.Sprintf("alerting.delivery.egress.cluster_cidrs[%d]", i), Msg: errCIDR}
		}
		p.ClusterCIDRs = append(p.ClusterCIDRs, pf.Masked())
	}
	for i, e := range c.Egress.Exceptions {
		org, err := uuid.Parse(e.Org)
		if err != nil {
			return egress.Policy{}, &Error{Key: fmt.Sprintf("egress.exceptions[%d].org", i), Msg: errExcOrg}
		}
		pf, err := netip.ParsePrefix(e.CIDR)
		if err != nil {
			return egress.Policy{}, &Error{Key: fmt.Sprintf("egress.exceptions[%d].cidr", i), Msg: errCIDR}
		}
		if p.Exceptions == nil {
			p.Exceptions = map[core.OrgID][]netip.Prefix{}
		}
		p.Exceptions[core.OrgID(org)] = append(p.Exceptions[core.OrgID(org)], pf.Masked())
	}
	return p, nil
}
