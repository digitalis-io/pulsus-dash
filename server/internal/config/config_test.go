package config

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// load runs Load over an in-memory YAML file (yml == "" means no file) and the given environment.
func load(t *testing.T, yml string, env ...string) (*Config, error) {
	t.Helper()
	src := Sources{Environ: env, ReadFile: func(string) ([]byte, error) { return []byte(yml), nil }}
	if yml != "" {
		src.ConfigPath = "pulsus-dash.yaml"
	}
	return Load(src)
}

func wantErr(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("got no error, want %q", want)
	}
	if err.Error() != want {
		t.Fatalf("error:\n got %q\nwant %q", err.Error(), want)
	}
}

func mustLoad(t *testing.T, yml string, env ...string) *Config {
	t.Helper()
	c, err := load(t, yml, env...)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if c == nil {
		t.Fatal("Load returned a nil config")
	}
	return c
}

func TestUnknownYAMLKey(t *testing.T) {
	_, err := load(t, "server:\n  lisen: x\n")
	wantErr(t, err, `config: unknown key "server.lisen" (line 2)`)
	_, err = load(t, "postgress: {}\n")
	wantErr(t, err, `config: unknown key "postgress" (line 1)`)
}

func TestUnknownEnvVar(t *testing.T) {
	_, err := load(t, "", "PULSUS_DASH_SERVER_LISEN=x")
	wantErr(t, err, "config: unknown environment variable PULSUS_DASH_SERVER_LISEN")
}

func TestClientVarAccepted(t *testing.T) {
	mustLoad(t, "", "PULSUS_DASH_DEV_BFF=http://localhost:8080")
}

func TestPrecedence(t *testing.T) {
	yml := "server:\n  listen: localhost:9000\n"
	if got := mustLoad(t, yml, "PULSUS_DASH_SERVER_LISTEN=localhost:9001").Server.Listen; got != "localhost:9001" {
		t.Errorf("env over YAML: Listen = %q, want localhost:9001", got)
	}
	if got := mustLoad(t, yml).Server.Listen; got != "localhost:9000" {
		t.Errorf("YAML over default: Listen = %q, want localhost:9000", got)
	}
	if got := mustLoad(t, "").Server.Listen; got != "0.0.0.0:8080" {
		t.Errorf("default: Listen = %q, want 0.0.0.0:8080", got)
	}
}

func checkDefaults(t *testing.T, c *Config) {
	t.Helper()
	if len(c.Server.Roles) != 1 || c.Server.Roles[0] != "all" {
		t.Errorf("server.roles = %v, want [all]", c.Server.Roles)
	}
	if c.Server.ShutdownGrace != Duration(15*time.Second) {
		t.Errorf("server.shutdown_grace = %v, want 15s", time.Duration(c.Server.ShutdownGrace))
	}
	if c.Postgres.AppURLRef != "" || c.Postgres.OwnerURLRef != "" {
		t.Errorf("postgres refs = %q %q, want empty", c.Postgres.AppURLRef, c.Postgres.OwnerURLRef)
	}
	if c.Postgres.PoolMax != 32 {
		t.Errorf("postgres.pool_max = %d, want 32", c.Postgres.PoolMax)
	}
	d := c.Datasource
	if d.URL != "" || d.Slug != "default" || d.Database != "" || d.ScopeOrgID != "" || d.CredentialsRef != "" {
		t.Errorf("datasource = %+v, want url \"\", slug default, rest empty", d)
	}
	if c.Bootstrap.OrgSlug != "default" || c.Bootstrap.OrgName != "Default organisation" {
		t.Errorf("bootstrap = %+v", c.Bootstrap)
	}
	if c.Log.Level != "info" || c.Log.Format != "json" {
		t.Errorf("log = %+v, want info/json", c.Log)
	}
	if c.AllowInlineSecrets {
		t.Error("allow_inline_secrets = true, want false")
	}
}

func TestDefaults(t *testing.T) {
	c := mustLoad(t, "")
	if c.Server.Listen != "0.0.0.0:8080" {
		t.Errorf("server.listen = %q, want 0.0.0.0:8080", c.Server.Listen)
	}
	checkDefaults(t, c)
}

func TestTypeErrors(t *testing.T) {
	_, err := load(t, "server:\n  listen: [1]\n")
	wantErr(t, err, "config: server.listen: must be a string (line 2)")
	_, err = load(t, "server: 3\n")
	wantErr(t, err, "config: server: must be a mapping (line 1)")
	_, err = load(t, "", "PULSUS_DASH_POSTGRES_POOL_MAX=x")
	wantErr(t, err, "config: PULSUS_DASH_POSTGRES_POOL_MAX: must be an integer")
}

func TestValidation(t *testing.T) {
	cases := []struct {
		name, yml string
		env       []string
		want      string
	}{
		{"listen", "server:\n  listen: nope\n", nil, "config: server.listen: must be host:port"},
		{"grace low", "server:\n  shutdown_grace: 500ms\n", nil, "config: server.shutdown_grace: must be between 1s and 30s"},
		{"grace high", "server:\n  shutdown_grace: 31s\n", nil, "config: server.shutdown_grace: must be between 1s and 30s"},
		{"app ref", "postgres:\n  app_url_ref: env:1X\n", nil, "config: postgres.app_url_ref: must be env:NAME or file:/absolute/path"},
		{"maint ref", "postgres:\n  maint_url_ref: file:relative\n", nil, "config: postgres.maint_url_ref: must be env:NAME or file:/absolute/path"},
		{"maint ref env", "", []string{"PULSUS_DASH_POSTGRES_MAINT_URL_REF=env:1X"}, "config: postgres.maint_url_ref: must be env:NAME or file:/absolute/path"},
		{"owner ref", "postgres:\n  owner_url_ref: file:relative\n", nil, "config: postgres.owner_url_ref: must be env:NAME or file:/absolute/path"},
		{"pool low", "postgres:\n  pool_max: 0\n", nil, "config: postgres.pool_max: must be between 1 and 512"},
		{"pool high", "postgres:\n  pool_max: 513\n", nil, "config: postgres.pool_max: must be between 1 and 512"},
		{"log level", "log:\n  level: loud\n", nil, "config: log.level: must be one of debug, info, warn, error"},
		{"log format", "log:\n  format: xml\n", nil, "config: log.format: must be one of json, text"},
		{"inline bool", "", []string{"PULSUS_DASH_ALLOW_INLINE_SECRETS=maybe"}, "config: PULSUS_DASH_ALLOW_INLINE_SECRETS: must be true or false"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := load(t, tc.yml, tc.env...)
			wantErr(t, err, tc.want)
		})
	}
	// Seed keys are checked only by SeedSettings: Load accepts invalid values.
	for _, yml := range []string{
		"datasource:\n  url: ftp://x\n",
		"datasource:\n  scope_org_id: \"a b\"\n",
		"bootstrap:\n  org_slug: Bad\n",
		"datasource:\n  credentials_ref: env:1X\n",
		"datasource:\n  credentials_ref: u:p\n",
	} {
		if _, err := load(t, yml); err != nil {
			t.Errorf("Load(%q) = %v, want success (seed keys are not value-checked by Load)", yml, err)
		}
	}
}

func TestInlineSecret(t *testing.T) {
	const refusal = "config: postgres.app_url_ref: inline secrets are refused; use env:NAME or file:PATH (or set allow_inline_secrets: true for development)"
	_, err := load(t, "postgres:\n  app_url_ref: \"postgres://u:hunter2@h/db\"\n")
	wantErr(t, err, refusal)
	if strings.Contains(err.Error(), "hunter2") {
		t.Fatal("error contains the literal secret")
	}
	_, err = SecretRef("postgres://u:hunter2@h/db").Resolve(Sources{}, false)
	if err == nil || strings.Contains(err.Error(), "hunter2") {
		t.Fatalf("Resolve without allow: err = %v, want a refusal without the secret", err)
	}
	c := mustLoad(t, "allow_inline_secrets: true\npostgres:\n  app_url_ref: \"postgres://u:hunter2@h/db\"\n")
	v, err := c.Postgres.AppURLRef.Resolve(Sources{}, c.AllowInlineSecrets)
	if err != nil || v != "postgres://u:hunter2@h/db" { //nolint:gosec // a test literal, not a credential
		t.Fatalf("Resolve with allow = %q, %v; want the literal", v, err)
	}
}

func TestSecretRefEnvFile(t *testing.T) {
	dir := t.TempDir()
	small := filepath.Join(dir, "small")
	big := filepath.Join(dir, "big")
	if err := os.WriteFile(small, []byte("v\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(big, make([]byte, 65*1024), 0o600); err != nil {
		t.Fatal(err)
	}
	src := Sources{Environ: []string{"PG_URL=v"}}

	got, err := SecretRef("env:PG_URL").Resolve(src, false)
	if err != nil || got != "v" {
		t.Errorf("env set: %q, %v", got, err)
	}
	c := mustLoad(t, "postgres:\n  app_url_ref: env:PG_URL\n")
	_, err = c.ResolveRef("postgres.app_url_ref", c.Postgres.AppURLRef, Sources{})
	wantErr(t, err, "config: postgres.app_url_ref: environment variable PG_URL is not set")

	got, err = SecretRef("file:"+small).Resolve(Sources{}, false)
	if err != nil || got != "v" {
		t.Errorf("file: %q, %v", got, err)
	}
	_, err = SecretRef("file:"+filepath.Join(dir, "missing")).Resolve(Sources{}, false)
	if err == nil || !strings.Contains(err.Error(), "cannot read file "+filepath.Join(dir, "missing")) {
		t.Errorf("missing file: %v", err)
	}
	_, err = SecretRef("file:"+big).Resolve(Sources{}, false)
	if err == nil || !strings.Contains(err.Error(), "larger than 64 KiB") {
		t.Errorf("big file: %v", err)
	}
	_, err = SecretRef("vault://x").Resolve(Sources{}, false)
	if err == nil || err.Error() != "vault references are not supported in this release" {
		t.Errorf("vault: %v", err)
	}
	_, err = SecretRef("env:1X").Resolve(src, false)
	if err == nil || err.Error() != "must be env:NAME or file:/absolute/path" {
		t.Errorf("env:1X: %v", err)
	}
}

func TestSeedSettings(t *testing.T) {
	const valid = "datasource:\n  url: http://localhost:3100\n"
	cases := []struct{ name, yml, want string }{
		{"no url", "", "config: datasource.url is required to seed the first organisation"},
		{"scheme", "datasource:\n  url: ftp://x\n", "config: datasource.url: scheme must be http or https"},
		{"credentials", "datasource:\n  url: https://u:hunter2@h\n", "config: datasource.url: must not contain credentials; use datasource.credentials_ref"},
		{"host", "datasource:\n  url: \"http:///x\"\n", "config: datasource.url: must have a host"},
		{"query", "datasource:\n  url: http://h/?a=1\n", "config: datasource.url: must not have a query or fragment"},
		{"fragment", "datasource:\n  url: http://h/#f\n", "config: datasource.url: must not have a query or fragment"},
		{"slug", valid + "  slug: Bad\n", "config: datasource.slug: must match ^[a-z0-9-]{1,40}$"},
		{"database", valid + "  database: \"a b\"\n", "config: datasource.database: must match ^[A-Za-z0-9_.-]{1,150}$"},
		{"scope", valid + "  scope_org_id: \"a b\"\n", "config: datasource.scope_org_id: must match ^[A-Za-z0-9_.-]{1,150}$"},
		{"inline creds", "allow_inline_secrets: true\n" + valid + "  credentials_ref: u:p\n", "config: datasource.credentials_ref: an inline secret cannot be stored in the tenant binding; use env:NAME or file:PATH"},
		{"env syntax", valid + "  credentials_ref: env:1X\n", "config: datasource.credentials_ref: must be env:NAME or file:/absolute/path"},
		{"file syntax", valid + "  credentials_ref: file:rel\n", "config: datasource.credentials_ref: must be env:NAME or file:/absolute/path"},
		{"org slug", valid + "bootstrap:\n  org_slug: Bad\n", "config: bootstrap.org_slug: must match ^[a-z0-9-]{1,40}$"},
		{"org name", valid + "bootstrap:\n  org_name: \"\"\n", "config: bootstrap.org_name: must be 1 to 200 characters"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := mustLoad(t, tc.yml)
			_, err := c.SeedSettings()
			wantErr(t, err, tc.want)
			if strings.Contains(err.Error(), "hunter2") {
				t.Fatal("error contains the URL password")
			}
		})
	}
	// Valid: the reference is returned as written (PDB_CREDS is unset, so it is not checked).
	c := mustLoad(t, valid+"  database: db1\n  scope_org_id: tenant-1\n  credentials_ref: env:PDB_CREDS\n")
	seed, err := c.SeedSettings()
	if err != nil {
		t.Fatalf("SeedSettings: %v", err)
	}
	want := "env:PDB_CREDS"
	if seed.Binding.CredentialsRef != want || seed.Binding.DatasourceURL != "http://localhost:3100" ||
		seed.Binding.Slug != "default" || seed.Binding.Database != "db1" || seed.Binding.ScopeOrgID != "tenant-1" ||
		seed.OrgSlug != "default" || seed.OrgName != "Default organisation" {
		t.Fatalf("seed = %+v", seed)
	}
}

func TestRequire(t *testing.T) {
	a := mustLoad(t, "postgres:\n  app_url_ref: env:A\n")
	if err := a.Require("serve"); err != nil {
		t.Errorf("(a) serve: %v", err)
	}
	wantErr(t, a.Require("migrate"), "config: postgres.owner_url_ref is required for migrate")

	b := mustLoad(t, "")
	wantErr(t, b.Require("serve"), "config: postgres.app_url_ref is required for serve")

	c := mustLoad(t, "postgres:\n  owner_url_ref: env:O\n")
	if err := c.Require("migrate"); err != nil {
		t.Errorf("(c) migrate: %v", err)
	}

	d := mustLoad(t, "postgres:\n  owner_url_ref: env:O\ndatasource:\n  url: http://localhost:3100\n")
	if err := d.Require("migrate"); err != nil {
		t.Errorf("(d) migrate: %v", err)
	}
	wantErr(t, d.Require("serve"), "config: postgres.app_url_ref is required for serve")

	// The secrets commands (#603).
	const kek = "kek:\n  provider: file\n  key_ref: env:K\n"
	for _, cmd := range []Command{"secrets rewrap", "secrets recover"} {
		wantErr(t, a.Require(cmd), "config: postgres.maint_url_ref is required for "+string(cmd))
		wantErr(t, mustLoad(t, "postgres:\n  maint_url_ref: env:M\n"+kek).Require(cmd), "config: postgres.app_url_ref is required for "+string(cmd))
		wantErr(t, mustLoad(t, "postgres:\n  app_url_ref: env:A\n  maint_url_ref: env:M\n").Require(cmd), "config: kek.key_ref: is required for "+string(cmd))
		if err := mustLoad(t, "postgres:\n  app_url_ref: env:A\n  maint_url_ref: env:M\n"+kek).Require(cmd); err != nil {
			t.Errorf("%s: %v", cmd, err)
		}
	}
	wantErr(t, a.Require("secrets check"), "config: postgres.maint_url_ref is required for secrets check")
	if err := mustLoad(t, "postgres:\n  maint_url_ref: env:M\n").Require("secrets check"); err != nil {
		t.Errorf("secrets check: %v", err)
	}
	wantErr(t, mustLoad(t, "postgres:\n  maint_url_ref: env:M\n").Require("secrets check --retired-kek"), "config: postgres.app_url_ref is required for secrets check --retired-kek")
	wantErr(t, mustLoad(t, "postgres:\n  app_url_ref: env:A\n  maint_url_ref: env:M\n").Require("secrets check --retired-kek"), "config: kek.key_ref: is required for secrets check --retired-kek")
	if err := mustLoad(t, "postgres:\n  app_url_ref: env:A\n").Require("serve"); err != nil {
		t.Errorf("serve does not need maint_url_ref: %v", err)
	}
}

func TestYAMLPasses(t *testing.T) {
	_, err := load(t, "datasource:\n  url: http://x\n  creds: y\n")
	wantErr(t, err, `config: unknown key "datasource.creds" (line 3)`)
	_, err = load(t, "server:\n  listen: a\n  listen: b\n")
	wantErr(t, err, `config: duplicate key "server.listen" (line 3)`)
	_, err = load(t, "a: 1\n---\nb: 2\n")
	wantErr(t, err, "config: the file must contain one YAML document")

	c := mustLoad(t, "server:\n  listen: \"localhost:1\"\n")
	if c.Server.Listen != "localhost:1" {
		t.Errorf("Listen = %q, want localhost:1", c.Server.Listen)
	}
	checkDefaults(t, c)
}

func TestValidateRoles(t *testing.T) {
	if err := ValidateRoles([]string{"all"}); err != nil {
		t.Errorf("[all]: %v", err)
	}
	for _, r := range []string{"api", "worker", "evaluator", "notifier", "ai"} {
		err := ValidateRoles([]string{r})
		wantErr(t, err, `role "`+r+`" is not available in this release: only "all" is supported`)
	}
	wantErr(t, ValidateRoles([]string{"bogus"}), `unknown role "bogus" (want all, api, worker, evaluator, notifier or ai)`)
	// Exactly [all] (review r1 #4).
	wantErr(t, ValidateRoles([]string{"all", "all"}), `roles must be exactly "all" in this release, not "all,all"`)
	wantErr(t, ValidateRoles(nil), `no role given: only "all" is supported`)
	wantErr(t, ValidateRoles([]string{}), `no role given: only "all" is supported`)
}

// refCase is one row of testdata/credentials_refs.json, shared with the SQL CHECK itest
// (internal/store), so Go and Postgres are held to the same byte-wise rule (review r1 #3).
type refCase struct {
	Ref   string `json:"ref"`
	Valid bool   `json:"valid"`
	Why   string `json:"why"`
}

func TestReferenceRuleBytes(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("testdata", "credentials_refs.json"))
	if err != nil {
		t.Fatal(err)
	}
	var cases []refCase
	if err := json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		if got := SecretRef(tc.Ref).check(false) == nil; got != tc.Valid {
			t.Errorf("%s: check = %v, want %v", tc.Why, got, tc.Valid)
		}
		c := mustLoad(t, "datasource:\n  url: http://localhost:3100\n  credentials_ref: "+strconv.Quote(tc.Ref)+"\n")
		_, err := c.SeedSettings()
		if (err == nil) != tc.Valid {
			t.Errorf("%s: SeedSettings = %v, want valid=%v", tc.Why, err, tc.Valid)
		}
	}
}

// U1
func TestPublicURLKey(t *testing.T) {
	if c := mustLoad(t, ""); c.Server.PublicURL != "" {
		t.Errorf("default server.public_url = %q, want empty", c.Server.PublicURL)
	}
	if c := mustLoad(t, "server:\n  public_url: https://dash.example.com/\n"); c.Server.PublicURL != "https://dash.example.com" {
		t.Errorf("server.public_url = %q, want https://dash.example.com", c.Server.PublicURL)
	}
	if c := mustLoad(t, "", "PULSUS_DASH_SERVER_PUBLIC_URL=http://localhost:8080"); c.Server.PublicURL != "http://localhost:8080" {
		t.Errorf("env server.public_url = %q", c.Server.PublicURL)
	}
	const (
		raw  = "config: server.public_url: must not contain credentials, a query or a fragment: links are made by adding a path to it"
		path = "config: server.public_url: must not contain a path: the app is served only at the root of its address, so the links in messages would not open"
	)
	for _, tc := range []struct{ value, want string }{
		{"ftp://x", "config: server.public_url: must be an absolute http or https URL"},
		{"dash.example.com", "config: server.public_url: must be an absolute http or https URL"},
		{"https://u:p@h", raw},
		{"https://h?q", raw},
		{"https://h/?q", raw},
		{"https://h?", raw},
		{"https://h/#f", raw},
		{"https://h/#", raw},
		{"https://h/dash?q", raw},
		{"https://h/dash", path},
		{"https://h/dash/", path},
		{"https://h:8443/a/b", path},
		{"https://h//", path},
		{"https://h/%2F", path},
		{"https://h/.", path},
	} {
		_, err := load(t, "", "PULSUS_DASH_SERVER_PUBLIC_URL="+tc.value)
		if err == nil || err.Error() != tc.want {
			t.Errorf("public_url %q: error %v, want %q", tc.value, err, tc.want)
		}
	}
}

// TestPublicURLPushBudget (#630 §3.4, T19-002): server.public_url is at most 40 characters (the
// push link's base), whether or not delivery runs; the trailing slash is trimmed first; empty is
// valid; the message never holds the URL.
func TestPublicURLPushBudget(t *testing.T) {
	url40 := "https://" + strings.Repeat("x", 28) + ".com" // 40
	url41 := "https://" + strings.Repeat("x", 29) + ".com"
	if c := mustLoad(t, "", "PULSUS_DASH_SERVER_PUBLIC_URL="+url40); c.Server.PublicURL != url40 {
		t.Errorf("40 characters: %q", c.Server.PublicURL)
	}
	if c := mustLoad(t, "", "PULSUS_DASH_SERVER_PUBLIC_URL="+url40+"/"); c.Server.PublicURL != url40 {
		t.Errorf("40 characters and a slash: %q, want %q", c.Server.PublicURL, url40)
	}
	if c := mustLoad(t, ""); c.Server.PublicURL != "" {
		t.Errorf("empty: %q", c.Server.PublicURL)
	}
	want := "config: server.public_url: too long for push links (at most 40 characters); use a shorter URL that reaches this server"
	for name, env := range map[string][]string{
		"41 characters":                    {"PULSUS_DASH_SERVER_PUBLIC_URL=" + url41},
		"41 characters, delivery disabled": {"PULSUS_DASH_SERVER_PUBLIC_URL=" + url41, "PULSUS_DASH_ALERTING_DELIVERY_ENABLED=false"},
	} {
		_, err := load(t, "", env...)
		if err == nil || err.Error() != want || strings.Contains(err.Error(), "xxxx") {
			t.Errorf("%s: error %v, want %q", name, err, want)
		}
	}
}

// unit:config-strict (extended, T06-019): pulsusdb.tenant_concurrency.
func TestTenantConcurrency(t *testing.T) {
	if c := mustLoad(t, ""); c.Pulsusdb.TenantConcurrency != 16 {
		t.Errorf("pulsusdb.tenant_concurrency = %d, want 16", c.Pulsusdb.TenantConcurrency)
	}
	if c := mustLoad(t, "pulsusdb:\n  tenant_concurrency: 1024\n"); c.Pulsusdb.TenantConcurrency != 1024 {
		t.Errorf("tenant_concurrency = %d, want 1024", c.Pulsusdb.TenantConcurrency)
	}
	for _, v := range []string{"0", "1025", "-1"} {
		_, err := load(t, "", "PULSUS_DASH_PULSUSDB_TENANT_CONCURRENCY="+v)
		wantErr(t, err, "config: pulsusdb.tenant_concurrency: must be between 1 and 1024")
	}
	_, err := load(t, "pulsusdb:\n  tenant_concurrency: 0\n")
	wantErr(t, err, "config: pulsusdb.tenant_concurrency: must be between 1 and 1024")
	_, err = load(t, "pulsusdb:\n  tenant_concurency: 3\n")
	wantErr(t, err, `config: unknown key "pulsusdb.tenant_concurency" (line 2)`)
}

// unit:config-strict (extended, T06-019; #570): pulsusdb.alerting_concurrency.
func TestAlertingConcurrency(t *testing.T) {
	if c := mustLoad(t, ""); c.Pulsusdb.AlertingConcurrency != 32 {
		t.Errorf("pulsusdb.alerting_concurrency = %d, want 32", c.Pulsusdb.AlertingConcurrency)
	}
	if c := mustLoad(t, "pulsusdb:\n  alerting_concurrency: 1024\n"); c.Pulsusdb.AlertingConcurrency != 1024 {
		t.Errorf("alerting_concurrency = %d, want 1024", c.Pulsusdb.AlertingConcurrency)
	}
	for _, v := range []string{"0", "1025", "-1"} {
		_, err := load(t, "", "PULSUS_DASH_PULSUSDB_ALERTING_CONCURRENCY="+v)
		wantErr(t, err, "config: pulsusdb.alerting_concurrency: must be between 1 and 1024")
	}
}

// unit:config-strict (extended, T06-019; #554): client.http2_in_flight and client.http2_low_in_flight.
func TestClientHTTP2Limits(t *testing.T) {
	c := mustLoad(t, "")
	if c.Client.HTTP2InFlight != 16 || c.Client.HTTP2LowInFlight != 10 {
		t.Errorf("client http2 limits = %d/%d, want 16/10", c.Client.HTTP2InFlight, c.Client.HTTP2LowInFlight)
	}
	c = mustLoad(t, "client:\n  http2_in_flight: 64\n  http2_low_in_flight: 63\n")
	if c.Client.HTTP2InFlight != 64 || c.Client.HTTP2LowInFlight != 63 {
		t.Errorf("client http2 limits = %d/%d, want 64/63", c.Client.HTTP2InFlight, c.Client.HTTP2LowInFlight)
	}
	c = mustLoad(t, "", "PULSUS_DASH_CLIENT_HTTP2_IN_FLIGHT=6", "PULSUS_DASH_CLIENT_HTTP2_LOW_IN_FLIGHT=1")
	if c.Client.HTTP2InFlight != 6 || c.Client.HTTP2LowInFlight != 1 {
		t.Errorf("client http2 limits = %d/%d, want 6/1", c.Client.HTTP2InFlight, c.Client.HTTP2LowInFlight)
	}
	const total = "config: client.http2_in_flight: must be between 6 and 64"
	const low = "config: client.http2_low_in_flight: must be at least 1 and less than client.http2_in_flight"
	for _, tc := range []struct {
		env  []string
		want string
	}{
		{[]string{"PULSUS_DASH_CLIENT_HTTP2_IN_FLIGHT=5"}, total},
		{[]string{"PULSUS_DASH_CLIENT_HTTP2_IN_FLIGHT=65"}, total},
		{[]string{"PULSUS_DASH_CLIENT_HTTP2_LOW_IN_FLIGHT=0"}, low},
		{[]string{"PULSUS_DASH_CLIENT_HTTP2_LOW_IN_FLIGHT=16"}, low},
		{[]string{"PULSUS_DASH_CLIENT_HTTP2_IN_FLIGHT=8"}, low}, // 10 non-interactive of 8
		{[]string{"PULSUS_DASH_CLIENT_HTTP2_IN_FLIGHT=x"}, "config: PULSUS_DASH_CLIENT_HTTP2_IN_FLIGHT: must be an integer"},
	} {
		_, err := load(t, "", tc.env...)
		wantErr(t, err, tc.want)
	}
	_, err := load(t, "client:\n  http2_inflight: 8\n")
	wantErr(t, err, `config: unknown key "client.http2_inflight" (line 2)`)
}

const weakMsg = "config: datasource.credentials_ref: the PulsusDB password must be at least 8 characters and must not be a number"

// unit:credential-strength (config half, §4.10): SeedSettings refuses a weak password when the
// reference resolves, and accepts an unresolvable one (migrate stores only the reference).
func TestSeedCredentialStrength(t *testing.T) {
	const yml = "datasource:\n  url: http://localhost:3100\n  credentials_ref: env:PW\n"
	for _, v := range []string{"u:1234567", "u:12345678", "u:", ":abcdefgh", "nocolon", "u:-1234567", "u:1.5e+300",
		"u:0x1p-1074", "u:+Infinity", "u:  12345678  ", "u:1_000_000"} {
		c := mustLoad(t, yml, "PW="+v)
		_, err := c.SeedSettings()
		wantErr(t, err, weakMsg)
		if err := c.CheckCredentials(); err == nil || err.Error() != weakMsg {
			t.Errorf("CheckCredentials(%q) = %v, want %q", v, err, weakMsg)
		}
	}
	c := mustLoad(t, yml, "PW=u:abcd1234")
	if _, err := c.SeedSettings(); err != nil {
		t.Errorf("u:abcd1234: %v", err)
	}
	c = mustLoad(t, yml)
	if _, err := c.SeedSettings(); err != nil {
		t.Errorf("PW unset: %v", err)
	}
	if err := c.CheckCredentials(); err != nil {
		t.Errorf("CheckCredentials with PW unset: %v", err)
	}
}

// TestAlertingLeaseBounds: the alerting.lease.* keys and their bounds, checked in order (plan #568
// §3.7, ADR-0073 §2).
func TestAlertingLeaseBounds(t *testing.T) {
	c := mustLoad(t, "")
	if l := c.Alerting.Lease; time.Duration(l.TTL) != 15*time.Second || time.Duration(l.Renew) != 5*time.Second ||
		time.Duration(l.Poll) != 2*time.Second || l.DSNRef != "" {
		t.Errorf("defaults = %+v, want ttl 15s, renew 5s, poll 2s, dsn_ref empty", l)
	}
	if c := mustLoad(t, "", "PULSUS_DASH_ALERTING_LEASE_DSN_REF=env:PG_LEASE"); c.Alerting.Lease.DSNRef != "env:PG_LEASE" {
		t.Errorf("dsn_ref from env = %q", c.Alerting.Lease.DSNRef)
	}
	const ttlRenew = "config: alerting.lease.ttl: must be at least 3 × alerting.lease.renew and at least alerting.lease.renew + 5s"
	const ttlPoll = "config: alerting.lease.ttl: ttl + poll + 3s must not exceed 30s (the minimum rule interval)"
	for _, tc := range []struct{ yml, want string }{
		{"alerting:\n  lease:\n    renew: 500ms\n", "config: alerting.lease.renew: must be between 1s and 10s"},
		{"alerting:\n  lease:\n    renew: 11s\n", "config: alerting.lease.renew: must be between 1s and 10s"},
		{"alerting:\n  lease:\n    poll: 11s\n", "config: alerting.lease.poll: must be between 500ms and 10s"},
		{"alerting:\n  lease:\n    poll: 400ms\n", "config: alerting.lease.poll: must be between 500ms and 10s"},
		{"alerting:\n  lease:\n    dsn_ref: \"postgres://x\"\n", "config: alerting.lease.dsn_ref: inline secrets are refused; use env:NAME or file:PATH (or set allow_inline_secrets: true for development)"},
		{"alerting:\n  lease:\n    ttl: 14s\n", ttlRenew},
		{"alerting:\n  lease:\n    renew: 1s\n    ttl: 5s\n", ttlRenew},
		{"alerting:\n  lease:\n    ttl: 25s\n    poll: 3s\n", ttlPoll},
	} {
		_, err := load(t, tc.yml)
		wantErr(t, err, tc.want)
	}
	for _, yml := range []string{
		"alerting:\n  lease:\n    renew: 1s\n    ttl: 6s\n",
		"alerting:\n  lease:\n    ttl: 25s\n    poll: 2s\n",
		"alerting:\n  lease:\n    renew: 5s\n    ttl: 20s\n    poll: 7s\n",
	} {
		if _, err := load(t, yml); err != nil {
			t.Errorf("%q: %v", yml, err)
		}
	}
}

// TestAlertingEvaluatorQueryTimeout: alerting.evaluator.query_timeout defaults to 30 s and is
// checked to 1 s to 30 s (#569).
func TestAlertingEvaluatorQueryTimeout(t *testing.T) {
	if c := mustLoad(t, ""); time.Duration(c.Alerting.Evaluator.QueryTimeout) != 30*time.Second {
		t.Errorf("default %v, want 30s", time.Duration(c.Alerting.Evaluator.QueryTimeout))
	}
	if c := mustLoad(t, "", "PULSUS_DASH_ALERTING_EVALUATOR_QUERY_TIMEOUT=5s"); time.Duration(c.Alerting.Evaluator.QueryTimeout) != 5*time.Second {
		t.Errorf("from env %v, want 5s", time.Duration(c.Alerting.Evaluator.QueryTimeout))
	}
	for _, v := range []string{"500ms", "31s"} {
		_, err := load(t, "alerting:\n  evaluator:\n    query_timeout: "+v+"\n")
		wantErr(t, err, "config: alerting.evaluator.query_timeout: must be between 1s and 30s")
	}
	for _, v := range []string{"1s", "30s"} {
		if _, err := load(t, "alerting:\n  evaluator:\n    query_timeout: "+v+"\n"); err != nil {
			t.Errorf("%s: %v", v, err)
		}
	}
}

// TestBurnLimitsConfig: alerting.evaluator.burn_buffer_bytes defaults to 512 MiB and is checked
// to 64 MiB–8 GiB; burn_max_series defaults to 1 000 and is checked to 1–10 000 (#684 §3.3).
func TestBurnLimitsConfig(t *testing.T) {
	c := mustLoad(t, "")
	if c.Alerting.Evaluator.BurnBufferBytes != 512<<20 || c.Alerting.Evaluator.BurnMaxSeries != 1000 {
		t.Errorf("defaults %d B, %d series; want 512 MiB, 1000", c.Alerting.Evaluator.BurnBufferBytes, c.Alerting.Evaluator.BurnMaxSeries)
	}
	c = mustLoad(t, "", "PULSUS_DASH_ALERTING_EVALUATOR_BURN_BUFFER_BYTES=67108864", "PULSUS_DASH_ALERTING_EVALUATOR_BURN_MAX_SERIES=10000")
	if c.Alerting.Evaluator.BurnBufferBytes != 64<<20 || c.Alerting.Evaluator.BurnMaxSeries != 10000 {
		t.Errorf("from env %d B, %d series", c.Alerting.Evaluator.BurnBufferBytes, c.Alerting.Evaluator.BurnMaxSeries)
	}
	for _, v := range []string{"33554432", "9663676416"} {
		_, err := load(t, "alerting:\n  evaluator:\n    burn_buffer_bytes: "+v+"\n")
		wantErr(t, err, "config: alerting.evaluator.burn_buffer_bytes: must be between 64 MiB and 8 GiB")
	}
	for _, v := range []string{"0", "10001"} {
		_, err := load(t, "alerting:\n  evaluator:\n    burn_max_series: "+v+"\n")
		wantErr(t, err, "config: alerting.evaluator.burn_max_series: must be between 1 and 10000")
	}
}

// TestKEKConfig covers the kek block's keys and messages (#571 §3.1, T19-010), in YAML and env.
func TestKEKConfig(t *testing.T) {
	cases := []struct {
		name, yml string
		env       []string
		want      string
	}{
		{"provider", "kek:\n  provider: kms\n", nil, "config: kek.provider: only file is supported in this release"},
		{"provider env", "", []string{"PULSUS_DASH_KEK_PROVIDER=vault"}, "config: kek.provider: only file is supported in this release"},
		{"key required", "kek:\n  provider: file\n", nil, "config: kek.key_ref: is required when kek.provider is file"},
		{"key without provider", "kek:\n  key_ref: env:KEK\n", nil, "config: kek.key_ref: needs kek.provider: file"},
		{"key without provider env", "", []string{"PULSUS_DASH_KEK_KEY_REF=env:KEK"}, "config: kek.key_ref: needs kek.provider: file"},
		{"key syntax", "kek:\n  provider: file\n  key_ref: file:relative\n", nil, "config: kek.key_ref: must be env:NAME or file:/absolute/path"},
		{"extra syntax", "kek:\n  provider: file\n  key_ref: env:KEK\n  extra_key_refs: [env:A, \"env:1X\"]\n", nil,
			"config: kek.extra_key_refs[1]: must be env:NAME or file:/absolute/path"},
		{"extra many", "kek:\n  provider: file\n  key_ref: env:KEK\n  extra_key_refs: [env:A, env:B, env:C, env:D, env:E]\n", nil,
			"config: kek.extra_key_refs: at most 4 references"},
		{"unknown", "kek:\n  path: /k\n", nil, `config: unknown key "kek.path" (line 2)`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := load(t, tc.yml, tc.env...)
			wantErr(t, err, tc.want)
		})
	}
	c := mustLoad(t, "", "PULSUS_DASH_KEK_PROVIDER=file", "PULSUS_DASH_KEK_KEY_REF=env:KEK", "PULSUS_DASH_KEK_EXTRA_KEY_REFS=env:A,env:B")
	if c.KEK.Provider != "file" || c.KEK.KeyRef != "env:KEK" || len(c.KEK.ExtraKeyRefs) != 2 || c.KEK.ExtraKeyRefs[1] != "env:B" {
		t.Errorf("kek from env = %+v", c.KEK)
	}
	c = mustLoad(t, "kek:\n  provider: file\n  key_ref: file:/k/key\n  extra_key_refs: [env:A]\n")
	if c.KEK.KeyRef != "file:/k/key" || len(c.KEK.ExtraKeyRefs) != 1 {
		t.Errorf("kek from YAML = %+v", c.KEK)
	}
	if c := mustLoad(t, ""); c.KEK.Provider != "" || c.KEK.KeyRef != "" {
		t.Errorf("default kek = %+v, want empty", c.KEK)
	}
}

// TestKEKKeys covers KEKKeys's decoding (#571 §3.1): no message carries key bytes.
func TestKEKKeys(t *testing.T) {
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 1)
	}
	other := make([]byte, 32)
	other[0] = 0xee
	b64 := base64.StdEncoding.EncodeToString(key)
	files := map[string]string{
		"/k/abc":   "abc",
		"/k/short": base64.StdEncoding.EncodeToString(key[:31]),
		"/k/valid": b64 + "\n",
		"/k/same":  b64,
		"/k/other": base64.StdEncoding.EncodeToString(other),
	}
	loadKEK := func(t *testing.T, yml string) *Config {
		t.Helper()
		src := Sources{ConfigPath: "c.yaml", ReadFile: func(p string) ([]byte, error) {
			if p == "c.yaml" {
				return []byte(yml), nil
			}
			if v, ok := files[p]; ok {
				return []byte(v), nil
			}
			return nil, os.ErrNotExist
		}}
		c, err := Load(src)
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		return c
	}
	kek := func(ref string, extra ...string) string {
		y := "kek:\n  provider: file\n  key_ref: file:" + ref + "\n"
		if len(extra) > 0 {
			y += "  extra_key_refs: [file:" + strings.Join(extra, ", file:") + "]\n"
		}
		return y
	}
	for _, tc := range []struct{ name, yml, want string }{
		{"missing", kek("/k/missing"), "config: kek.key_ref: cannot read file /k/missing"},
		{"not base64", kek("/k/abc"), "config: kek.key_ref: must be 32 bytes, base64-encoded"},
		{"31 bytes", kek("/k/short"), "config: kek.key_ref: must be 32 bytes, base64-encoded"},
		{"repeat", kek("/k/valid", "/k/same"), "config: kek.extra_key_refs[0]: repeats another KEK"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := loadKEK(t, tc.yml).KEKKeys()
			wantErr(t, err, tc.want)
			if strings.Contains(err.Error(), b64[:12]) {
				t.Error("message carries key material")
			}
		})
	}
	cur, extra, err := loadKEK(t, kek("/k/valid", "/k/other")).KEKKeys()
	if err != nil || len(cur) != 32 || cur[0] != 1 || len(extra) != 1 || extra[0][0] != 0xee {
		t.Fatalf("KEKKeys = %d B, %d extra, %v", len(cur), len(extra), err)
	}
	cur, extra, err = mustLoad(t, "").KEKKeys()
	if cur != nil || extra != nil || err != nil {
		t.Errorf("no kek: %v %v %v, want nil, nil, nil", cur, extra, err)
	}
}

// TestEgressConfigCheck: an exception outside the private ranges, one overlapping a cluster CIDR,
// and an organisation that is not a uuid are refused, naming the key (T18-021).
func TestEgressConfigCheck(t *testing.T) {
	const org = "01890000-0000-7000-8000-000000000001"
	cases := []struct{ name, yml, want string }{
		{"link-local", "egress:\n  exceptions: [{org: " + org + ", cidr: 169.254.0.0/16}]\n", "config: egress.exceptions[0].cidr: "},
		{"public", "egress:\n  exceptions: [{org: " + org + ", cidr: 10.0.0.0/8}, {org: " + org + ", cidr: 8.8.8.0/24}]\n", "config: egress.exceptions[1].cidr: "},
		{"cluster overlap", "alerting:\n  delivery:\n    egress:\n      cluster_cidrs: [10.96.0.0/12]\negress:\n  exceptions: [{org: " + org + ", cidr: 10.0.0.0/8}]\n",
			"config: egress.exceptions[0].cidr: "},
		{"org", "egress:\n  exceptions: [{org: acme, cidr: 10.1.0.0/16}]\n", "config: egress.exceptions[0].org: "},
		{"cluster cidr", "alerting:\n  delivery:\n    egress:\n      cluster_cidrs: [nope]\n", "config: alerting.delivery.egress.cluster_cidrs[0]: "},
		{"mode", "egress:\n  mode: closed\n", "config: egress.mode: "},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := load(t, tc.yml)
			if err == nil || !strings.HasPrefix(err.Error(), tc.want) {
				t.Errorf("Load = %v, want an error starting %q", err, tc.want)
			}
		})
	}
	c := mustLoad(t, "alerting:\n  delivery:\n    egress:\n      cluster_cidrs: [10.96.0.0/12]\negress:\n  allow_http: true\n  exceptions: [{org: "+org+", cidr: 192.168.10.0/24}, {org: "+org+", cidr: 127.0.0.0/8}]\n")
	p, err := c.EgressPolicy()
	if err != nil {
		t.Fatalf("EgressPolicy: %v", err)
	}
	if p.Mode != "open" || !p.AllowHTTP || len(p.ClusterCIDRs) != 1 || len(p.Exceptions) != 1 {
		t.Errorf("policy %+v", p)
	}
	for _, ps := range p.Exceptions {
		if len(ps) != 2 {
			t.Errorf("exceptions %v, want both CIDRs for the organisation", ps)
		}
	}
	d := mustLoad(t, "").Alerting.Delivery
	if d.Workers != 16 || time.Duration(d.Poll) != time.Second || time.Duration(d.KeepDone) != 24*time.Hour || time.Duration(d.JobLifetime) != 24*time.Hour {
		t.Errorf("delivery defaults %+v", d)
	}
	for _, tc := range []struct{ yml, want string }{
		{"alerting:\n  delivery:\n    workers: 0\n", "config: alerting.delivery.workers: "},
		{"alerting:\n  delivery:\n    poll: 100ms\n", "config: alerting.delivery.poll: "},
		{"alerting:\n  delivery:\n    keep_done: 30m\n", "config: alerting.delivery.keep_done: "},
		{"alerting:\n  delivery:\n    job_lifetime: 200h\n", "config: alerting.delivery.job_lifetime: "},
	} {
		if _, err := load(t, tc.yml); err == nil || !strings.HasPrefix(err.Error(), tc.want) {
			t.Errorf("Load(%q) = %v, want %q…", tc.yml, err, tc.want)
		}
	}
	c = mustLoad(t, "", "PULSUS_DASH_EGRESS_EXCEPTIONS="+org+"=10.2.0.0/16")
	if len(c.Egress.Exceptions) != 1 || c.Egress.Exceptions[0].CIDR != "10.2.0.0/16" {
		t.Errorf("exceptions from env %+v", c.Egress.Exceptions)
	}
}

// TestDeliveryKEK (#617): delivery is enabled by default and then needs a KEK; disabled needs none.
func TestDeliveryKEK(t *testing.T) {
	want := "config: kek.provider: is required when alerting.delivery.enabled is true (configure a KEK, or set alerting.delivery.enabled: false)"
	c := mustLoad(t, "")
	if !c.Alerting.Delivery.Enabled {
		t.Error("alerting.delivery.enabled defaults to false, want true")
	}
	if err := c.CheckDeliveryKEK(); err == nil || err.Error() != want {
		t.Errorf("CheckDeliveryKEK() = %v, want %q", err, want)
	}
	for _, c := range []*Config{mustLoad(t, "alerting:\n  delivery:\n    enabled: false\n"),
		mustLoad(t, "", "PULSUS_DASH_ALERTING_DELIVERY_ENABLED=false")} {
		if c.Alerting.Delivery.Enabled || c.CheckDeliveryKEK() != nil {
			t.Errorf("disabled: enabled %v check %v, want false and nil", c.Alerting.Delivery.Enabled, c.CheckDeliveryKEK())
		}
	}
	k := mustLoad(t, "kek:\n  provider: file\n  key_ref: env:DASH_TEST_KEK\n")
	if err := k.CheckDeliveryKEK(); err != nil {
		t.Errorf("with a KEK provider: %v", err)
	}
}

// TestAdminListen (#580, T19-018): server.admin_listen defaults to the IPv4 loopback on port 9090,
// "" disables the admin listener, and anything else must be host:port.
func TestAdminListen(t *testing.T) {
	if got := mustLoad(t, "").Server.AdminListen; got != "127.0.0.1:9090" {
		t.Errorf("default server.admin_listen = %q, want 127.0.0.1:9090", got)
	}
	if got := mustLoad(t, "server:\n  admin_listen: \"\"\n").Server.AdminListen; got != "" {
		t.Errorf("server.admin_listen \"\" = %q, want \"\" (disabled)", got)
	}
	if got := mustLoad(t, "", "PULSUS_DASH_SERVER_ADMIN_LISTEN=").Server.AdminListen; got != "" {
		t.Errorf("PULSUS_DASH_SERVER_ADMIN_LISTEN= gives %q, want \"\" (disabled)", got)
	}
	if got := mustLoad(t, "server:\n  admin_listen: 0.0.0.0:9191\n").Server.AdminListen; got != "0.0.0.0:9191" {
		t.Errorf("server.admin_listen = %q, want 0.0.0.0:9191", got)
	}
	_, err := load(t, "server:\n  admin_listen: x\n")
	wantErr(t, err, "config: server.admin_listen: must be host:port")
}

// TestHeartbeatConfig (#645 §3.8): alerting.heartbeat's references in YAML and env, the token
// needing the URL, inline values per allow_inline_secrets, and delivery being required.
func TestHeartbeatConfig(t *testing.T) {
	if c := mustLoad(t, ""); c.Alerting.Heartbeat.ReceiverURLRef != "" || c.Alerting.Heartbeat.ReceiverTokenRef != "" {
		t.Errorf("default heartbeat = %+v, want empty", c.Alerting.Heartbeat)
	}
	c := mustLoad(t, "alerting:\n  heartbeat:\n    receiver_url_ref: env:HB_URL\n")
	if c.Alerting.Heartbeat.ReceiverURLRef != "env:HB_URL" || c.Alerting.Heartbeat.ReceiverTokenRef != "" {
		t.Errorf("URL only = %+v", c.Alerting.Heartbeat)
	}
	c = mustLoad(t, "", "PULSUS_DASH_ALERTING_HEARTBEAT_RECEIVER_URL_REF=file:/run/hb/url", "PULSUS_DASH_ALERTING_HEARTBEAT_RECEIVER_TOKEN_REF=env:HB_TOKEN")
	if c.Alerting.Heartbeat.ReceiverURLRef != "file:/run/hb/url" || c.Alerting.Heartbeat.ReceiverTokenRef != "env:HB_TOKEN" {
		t.Errorf("URL and token from env = %+v", c.Alerting.Heartbeat)
	}
	_, err := load(t, "alerting:\n  heartbeat:\n    receiver_token_ref: env:HB_TOKEN\n")
	wantErr(t, err, "config: alerting.heartbeat.receiver_token_ref requires receiver_url_ref")
	_, err = load(t, "", "PULSUS_DASH_ALERTING_HEARTBEAT_RECEIVER_TOKEN_REF=env:HB_TOKEN")
	wantErr(t, err, "config: alerting.heartbeat.receiver_token_ref requires receiver_url_ref")
	_, err = load(t, "alerting:\n  heartbeat:\n    receiver_url_ref: \"https://hb.example.test/ping\"\n")
	wantErr(t, err, "config: alerting.heartbeat.receiver_url_ref: inline secrets are refused; use env:NAME or file:PATH (or set allow_inline_secrets: true for development)")
	_, err = load(t, "alerting:\n  heartbeat:\n    receiver_url_ref: env:HB_URL\n    receiver_token_ref: \"s3cret-token\"\n")
	wantErr(t, err, "config: alerting.heartbeat.receiver_token_ref: inline secrets are refused; use env:NAME or file:PATH (or set allow_inline_secrets: true for development)")
	if _, err := load(t, "allow_inline_secrets: true\nalerting:\n  heartbeat:\n    receiver_url_ref: \"https://hb.example.test/ping\"\n"); err != nil {
		t.Errorf("inline with allow_inline_secrets: %v", err)
	}
	_, err = load(t, "alerting:\n  delivery:\n    enabled: false\n  heartbeat:\n    receiver_url_ref: env:HB_URL\n")
	wantErr(t, err, "config: alerting.heartbeat requires alerting.delivery.enabled")
	_, err = load(t, "alerting:\n  heartbeat:\n    receiver_url_ref: env:HB_URL\n", "PULSUS_DASH_ALERTING_DELIVERY_ENABLED=false")
	wantErr(t, err, "config: alerting.heartbeat requires alerting.delivery.enabled")
}

// server.trusted_proxies (#60): "not set" is told from an empty list, in the file and in the environment.
func TestTrustedProxies(t *testing.T) {
	const env = "PULSUS_DASH_SERVER_TRUSTED_PROXIES="
	for _, c := range []struct {
		name, yml string
		env       []string
		set       bool
		want      string
	}{
		{"absent", "", nil, false, "[]"},
		{"empty", "server:\n  trusted_proxies: []\n", nil, true, "[]"},
		{"empty in the environment", "", []string{env}, true, "[]"},
		{"two", "server:\n  trusted_proxies: [10.1.2.3/8, 'fd00::/8']\n", nil, true, "[10.0.0.0/8 fd00::/8]"},
		{"the environment", "server:\n  trusted_proxies: []\n", []string{env + "192.0.2.1/32, 10.0.0.0/8"}, true, "[192.0.2.1/32 10.0.0.0/8]"},
	} {
		src := Sources{ConfigPath: "c.yaml", Environ: c.env, ReadFile: func(string) ([]byte, error) { return []byte(c.yml), nil }}
		cfg, err := Load(src)
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		got, set, err := cfg.TrustedProxies()
		if err != nil || set != c.set || fmt.Sprint(got) != c.want {
			t.Errorf("%s: %v, set %v, %v; want %s, %v", c.name, got, set, err, c.want, c.set)
		}
	}
	for _, bad := range []string{"10.0.0.1", "proxy", "'::ffff:10.0.0.0/104'"} {
		src := Sources{ConfigPath: "c.yaml", ReadFile: func(string) ([]byte, error) { return []byte("server:\n  trusted_proxies: [" + bad + "]\n"), nil }}
		if _, err := Load(src); err == nil || !strings.HasPrefix(err.Error(), "config: server.trusted_proxies[0]: ") {
			t.Errorf("%s: %v", bad, err)
		}
	}
}
