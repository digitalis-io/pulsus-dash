//go:build itest

package gateway_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestTemplatePreview (itest:template-preview, ALR-064): the preview renders the sample under the
// organisation's saved policy, with the email kind's HTML and the SMS cut, and lists an
// override's syntax error with its position; an override calls the stored library, and a draft
// library entry previews in its place (#628).
func TestTemplatePreview(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			tdb := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatal(err)
			}
			db, err := store.Open(ctx, tdb.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			org := core.OrgID(uuid.MustParse(storetest.QueryString(t, tdb.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
			rc := &core.RequestCtx{Org: org, Actor: core.LocalActor(), RequestID: "itest", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
			doc := `{"schemaVersion":1,"rules":[{"name":"oncall","match":"value","pattern":"oncall@[a-z.]+"}]}`
			if _, err := redact.NewService(db, nil).Save(ctx, rc, 0, []byte(doc)); err != nil {
				t.Fatal(err)
			}
			svc := contacts.New(db, nil, slog.New(slog.DiscardHandler), true, nil)
			srv := httptest.NewServer(gateway.New(gateway.Deps{Logger: slog.New(slog.DiscardHandler), ContactPoints: svc, Templates: svc, Org: org}))
			t.Cleanup(srv.Close)
			post := func(body string) (int, map[string]any) {
				res, err := srv.Client().Post(srv.URL+"/api/dash/v1/alerting/templates/preview", "application/json", strings.NewReader(body))
				if err != nil {
					t.Fatal(err)
				}
				defer func() { _ = res.Body.Close() }()
				raw, _ := io.ReadAll(res.Body)
				var m map[string]any
				_ = json.Unmarshal(raw, &m)
				if res.StatusCode == http.StatusOK && res.Header.Get("Cache-Control") != "no-store" {
					t.Error("the preview is cacheable")
				}
				return res.StatusCode, m
			}
			st, m := post(`{"kind":"email","templates":{"text":"owner {{ .CommonLabels.owner }}"}}`)
			out, _ := m["outputs"].(map[string]any)
			text, _ := out["text"].(string)
			html, _ := out["html"].(string)
			sms, _ := out["sms"].(string)
			if st != http.StatusOK || m["ok"] != true || m["fallback"] != nil || !strings.HasPrefix(text, "owner [redacted-") ||
				strings.Contains(text+html+sms, "oncall@example.test") || !strings.Contains(html, "<table") || sms == "" ||
				utf8.RuneCountInString(sms) > 160 {
				t.Errorf("preview: %d %v", st, m)
			}
			st, m = post(`{"kind":"webhook","templates":{"text":"{{ .Foo"}}`)
			errs, _ := m["errors"].([]any)
			if st != http.StatusOK || m["ok"] != false || m["fallback"] != "parse" || len(errs) != 1 {
				t.Fatalf("parse error: %d %v", st, m)
			}
			e, _ := errs[0].(map[string]any)
			if e["template"] != "text" || e["code"] != "parse" || e["line"] != float64(1) {
				t.Errorf("error %v, want {text, parse, 1}", e)
			}
			if st, _ := post(`{"kind":"pager"}`); st != http.StatusUnprocessableEntity {
				t.Errorf("unknown kind: %d", st)
			}
			if st, _ := post(`{"kind":"email","extra":1}`); st != http.StatusBadRequest {
				t.Errorf("unknown member: %d", st)
			}
			if st, _ := post(`{"kind":"email","templates":{"Title":"x"}}`); st != http.StatusBadRequest {
				t.Errorf("a case variant of a member: %d, want 400", st)
			}
			if st, m := post(`{"kind":"email","templates":{"title":null,"text":"x"}}`); st != http.StatusOK || m["ok"] != true {
				t.Errorf("a null member: %d %v", st, m)
			}
			// The stored library (#628): an override calls its entry.
			if _, err := svc.CreateNotificationTemplate(ctx, rc, "footer", `{{ define "footer" }}stored-footer{{ end }}`); err != nil {
				t.Fatal(err)
			}
			calling := `"templates":{"text":"{{ template \"footer\" . }}"}`
			st, m = post(`{"kind":"webhook",` + calling + `}`)
			if out, _ := m["outputs"].(map[string]any); st != http.StatusOK || m["ok"] != true || out["text"] != "stored-footer" {
				t.Errorf("stored library: %d %v", st, m)
			}
			// A draft entry that does not parse: a library error, the stored library renders.
			st, m = post(`{"kind":"webhook",` + calling + `,"library":{"name":"footer","body":"{{"}}`)
			errs, _ = m["errors"].([]any)
			out, _ = m["outputs"].(map[string]any)
			if st != http.StatusOK || m["ok"] != false || len(errs) != 1 || errs[0].(map[string]any)["template"] != "library" || out["text"] != "stored-footer" {
				t.Errorf("bad draft: %d %v", st, m)
			}
			st, m = post(`{"kind":"webhook",` + calling + `,"library":{"name":"footer","body":"{{ define \"footer\" }}draft{{ end }}"}}`)
			if out, _ := m["outputs"].(map[string]any); st != http.StatusOK || m["ok"] != true || out["text"] != "draft" {
				t.Errorf("clean draft: %d %v", st, m)
			}
			if st, _ := post(`{"kind":"webhook","library":{"name":"footer"}}`); st != http.StatusBadRequest {
				t.Errorf("a draft without body: %d, want 400", st)
			}
		})
	}
}

// TestTemplatePreviewPush (ALR-065, #630 §3.3): the preview's outputs carry the sample's push, as
// the default-template golden has it without the RCA card.
func TestTemplatePreviewPush(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			tdb := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatal(err)
			}
			db, err := store.Open(ctx, tdb.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			org := core.OrgID(uuid.MustParse(storetest.QueryString(t, tdb.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
			svc := contacts.New(db, nil, slog.New(slog.DiscardHandler), true, nil)
			srv := httptest.NewServer(gateway.New(gateway.Deps{Logger: slog.New(slog.DiscardHandler), ContactPoints: svc, Templates: svc, Org: org}))
			t.Cleanup(srv.Close)
			res, err := srv.Client().Post(srv.URL+"/api/dash/v1/alerting/templates/preview", "application/json", strings.NewReader(`{"kind":"slack"}`))
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = res.Body.Close() }()
			var m struct {
				Outputs map[string]any `json:"outputs"`
			}
			if err := json.NewDecoder(res.Body).Decode(&m); err != nil {
				t.Fatal(err)
			}
			want := "● Firing (2): Checkout error rate · critical https://dash.example.test/a/checkout-errors/00000000000000a1/hjamc.hjap9"
			if res.StatusCode != http.StatusOK || m.Outputs["push"] != want {
				t.Errorf("preview %d push %q, want %q", res.StatusCode, m.Outputs["push"], want)
			}
		})
	}
}
