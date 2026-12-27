//go:build itest

package contacts_test

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"maps"
	"net/http"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// cp is a contact point body: one webhook integration "a1" with settings.
type cp struct {
	UID          string           `json:"uid,omitempty"`
	Name         string           `json:"name"`
	IsDefault    bool             `json:"isDefault,omitempty"`
	Delivery     map[string]any   `json:"delivery,omitempty"`
	Integrations []map[string]any `json:"integrations"`
}

func (c cp) json(t *testing.T) string {
	t.Helper()
	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func hook(uid string, settings map[string]any) map[string]any {
	return map[string]any{"uid": uid, "kind": "webhook", "settings": settings}
}

func value(v string) map[string]string { return map[string]string{"value": v} }

// newCP is a contact point with one webhook integration a1 and the given timeout.
func newCP(uid string, timeout int, settings map[string]any) cp {
	return cp{UID: uid, Name: "SRE " + uid, Delivery: map[string]any{"timeoutSeconds": timeout},
		Integrations: []map[string]any{hook("a1", settings)}}
}

// create posts c and fails unless it is created.
func (e *env) create(t *testing.T, c cp) resp {
	t.Helper()
	r := e.do(t, http.MethodPost, cpRoute, c.json(t))
	if r.status != http.StatusCreated {
		t.Fatalf("create %s: %d %s", c.UID, r.status, r.raw)
	}
	return r
}

// settingsOf is the stored integrations JSON of a contact point.
func (e *env) stored(t *testing.T, uid string) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, "SELECT integrations::text FROM contact_points WHERE uid = $1", uid)
}

// slotsOnlyRefs fails unless every secret slot of the stored integrations is {"ref"}.
func slotsOnlyRefs(t *testing.T, stored string, pointers ...string) {
	t.Helper()
	var integs []struct {
		Settings map[string]any `json:"settings"`
	}
	if err := json.Unmarshal([]byte(stored), &integs); err != nil {
		t.Fatal(err)
	}
	for _, p := range pointers {
		var node any = integs[0].Settings
		for _, part := range strings.Split(strings.TrimPrefix(p, "/"), "/") {
			switch n := node.(type) {
			case map[string]any:
				node = n[part]
			case []any:
				i := 0
				for _, c := range part {
					i = i*10 + int(c-'0')
				}
				node = n[i]
			}
		}
		m, _ := node.(map[string]any)
		if _, err := uuid.Parse(func() string { s, _ := m["ref"].(string); return s }()); len(m) != 1 || err != nil {
			t.Errorf("stored slot %s = %v, want {ref}", p, node)
		}
	}
}

// TestContactPointCRUD (itest:contact-point-crud, T11-005): create, read, list, save, a no-op
// save, delete, the reserved uid, and the audit chain.
func TestContactPointCRUD(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			body := newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/pager"),
				"auth": map[string]any{"kind": "bearer", "token": value("token-0123456789")}})
			r := e.create(t, body)
			if r.header.Get("ETag") != `"1"` || r.header.Get("Location") != cpRoute+"/pager" {
				t.Errorf("create ETag %q Location %q", r.header.Get("ETag"), r.header.Get("Location"))
			}
			g := e.do(t, http.MethodGet, cpRoute+"/pager", "")
			if g.status != http.StatusOK || g.header.Get("ETag") != `"1"` || g.body["name"] != "SRE pager" {
				t.Fatalf("get: %d %s", g.status, g.raw)
			}
			l := e.do(t, http.MethodGet, cpRoute, "")
			if l.status != http.StatusOK || strings.Contains(string(l.raw), "settings") || l.body["truncated"] != false {
				t.Errorf("list: %d %s", l.status, l.raw)
			}
			renamed := strings.Replace(string(g.raw), `"SRE pager"`, `"SRE pager 2"`, 1)
			p := e.do(t, http.MethodPut, cpRoute+"/pager", renamed, "If-Match", `"1"`)
			if p.status != http.StatusOK || p.body["changed"] != true || p.header.Get("ETag") != `"2"` {
				t.Fatalf("save: %d %s", p.status, p.raw)
			}
			audits := len(e.audits(t))
			p = e.do(t, http.MethodPut, cpRoute+"/pager", renamed, "If-Match", `"2"`)
			if p.status != http.StatusOK || p.body["changed"] != false || p.header.Get("ETag") != `"2"` {
				t.Fatalf("no-op save: %d %s", p.status, p.raw)
			}
			if n := len(e.audits(t)); n != audits {
				t.Errorf("no-op save wrote %d audit events", n-audits)
			}
			if d := e.do(t, http.MethodDelete, cpRoute+"/pager", "", "If-Match", `"2"`); d.status != http.StatusNoContent {
				t.Fatalf("delete: %d %s", d.status, d.raw)
			}
			if g := e.do(t, http.MethodGet, cpRoute+"/pager", ""); g.status != http.StatusNotFound {
				t.Errorf("get after delete: %d", g.status)
			}
			again := e.do(t, http.MethodPost, cpRoute, body.json(t))
			if code, reason := errorOf(again); again.status != http.StatusConflict || code != "conflict" || reason != "uid_taken" || again.body["current"] != nil {
				t.Errorf("create a deleted uid: %d %s", again.status, again.raw)
			}
			want := "secret.set,secret.set,contact_point.create,contact_point.update,secret.delete,secret.delete,contact_point.delete"
			if got := strings.Join(e.audits(t), ","); got != want {
				t.Errorf("audit %s, want %s", got, want)
			}
			diff := storetest.QueryString(t, e.tdb.SuperURL, "SELECT diff::text FROM audit_events WHERE action = 'contact_point.create'")
			if !strings.Contains(diff, `"url": {"set": true}`) || strings.Contains(diff, "last4") || strings.Contains(diff, "rotated_at") || strings.Contains(diff, `"ref"`) {
				t.Errorf("create diff %s, want slots {\"set\": true} only", diff)
			}
			verifyChain(t, e)
			for _, s := range []string{"https://hook.example.test/pager", "token-0123456789"} {
				secretstest.AssertAbsent(t, []byte(s), e.dump(t)...)
			}
		})
	}
}

// verifyChain recomputes every audit hash of the organisation (T11-017).
func verifyChain(t *testing.T, e *env) {
	t.Helper()
	rows := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT id::text, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
		actor_kind, coalesce(actor_id::text, ''), action, coalesce(resource_kind, ''), coalesce(resource_id, ''), coalesce(request_id, ''),
		coalesce(diff::text, ''), coalesce(encode(prev_hash, 'hex'), ''), encode(hash, 'hex')
		FROM audit_events WHERE org_id = $1 ORDER BY at, id`, uuid.UUID(e.org))
	prevHash := ""
	for i, r := range rows {
		at, err := time.Parse("2006-01-02T15:04:05.000000Z", r[1])
		if err != nil {
			t.Fatal(err)
		}
		ev := core.AuditEvent{ID: uuid.MustParse(r[0]), At: at, Actor: core.Actor{Kind: core.ActorKind(r[2])}, Action: r[4],
			ResourceKind: r[5], ResourceID: r[6], RequestID: r[7]}
		if r[3] != "" {
			ev.Actor.ID = uuid.MustParse(r[3])
		}
		if r[8] != "" {
			ev.Diff = []byte(r[8])
		}
		if r[9] != prevHash {
			t.Errorf("event %d prev_hash %s, want %s", i, r[9], prevHash)
		}
		prev, _ := hex.DecodeString(r[9])
		h, err := store.AuditHash(prev, e.org, ev)
		if err != nil {
			t.Fatal(err)
		}
		if hex.EncodeToString(h[:]) != r[10] {
			t.Errorf("event %d (%s) hash does not verify", i, ev.Action)
		}
		prevHash = r[10]
	}
}

// TestContactPointSecretsWriteOnly (itest:secret-write-only, HTTP half; ALR-062, T18-020,
// T11-004): no secret leaves in any form; reads show statuses; rows keep refs only.
func TestContactPointSecretsWriteOnly(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			url := "https://hook.example.test/" + strings.Repeat("u", 41-len("https://hook.example.test/"))
			token, xkey, signing := "tok-0123456789a", "xkey-0123456789abcdefghi", "sign-0123456789abcde"
			if len(url) != 41 || len(token) != 15 || len(xkey) != 24 || len(signing) != 20 {
				t.Fatal("fixture lengths")
			}
			e.create(t, newCP("pager", 10, map[string]any{"url": value(url), "auth": map[string]any{"kind": "bearer", "token": value(token)},
				"headers": []any{map[string]any{"name": "X-Team", "value": "sre"}, map[string]any{"name": "X-Key", "secretValue": value(xkey)}},
				"signing": map[string]any{"secret": value(signing)}}))
			g := e.do(t, http.MethodGet, cpRoute+"/pager", "")
			integ := g.body["integrations"].([]any)[0].(map[string]any)
			settings := integ["settings"].(map[string]any)
			u := settings["url"].(map[string]any)
			if u["set"] != true || u["last4"] != "uuuu" || u["rotated_at"] == nil {
				t.Errorf("url status %v, want {set, last4, rotated_at}", u)
			}
			tok := settings["auth"].(map[string]any)["token"].(map[string]any)
			if tok["set"] != true || tok["last4"] != nil {
				t.Errorf("token status %v, want set without last4", tok)
			}
			e.do(t, http.MethodGet, cpRoute, "")
			renamed := strings.Replace(string(g.raw), `"SRE pager"`, `"SRE pager 2"`, 1)
			if p := e.do(t, http.MethodPut, cpRoute+"/pager", renamed, "If-Match", `"1"`); p.status != http.StatusOK {
				t.Fatalf("save: %d %s", p.status, p.raw)
			}
			stale := e.do(t, http.MethodPut, cpRoute+"/pager", string(g.raw), "If-Match", `"1"`)
			if stale.status != http.StatusConflict || stale.body["current"] == nil {
				t.Errorf("stale save: %d %s", stale.status, stale.raw)
			}
			e.mu.Lock()
			for i, r := range e.responses {
				if strings.Contains(string(r), `"ref"`) {
					t.Errorf("response %d carries a ref", i)
				}
			}
			e.mu.Unlock()
			slotsOnlyRefs(t, e.stored(t, "pager"), "/url", "/auth/token", "/headers/1/secretValue", "/signing/secret")
			for _, s := range []string{url, token, xkey, signing} {
				secretstest.AssertAbsent(t, []byte(s), e.dump(t)...)
			}
		})
	}
}

// TestContactPointEchoRoundTrip (T18-020): the unmodified GET body saved with its ETag is a no-op.
func TestContactPointEchoRoundTrip(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/0123456789abcdef"),
				"headers": []any{map[string]any{"name": "X-Key", "secretValue": value("xkey-0123456789")}}}))
			before, audits := e.stored(t, "pager"), len(e.audits(t))
			g := e.do(t, http.MethodGet, cpRoute+"/pager", "")
			p := e.do(t, http.MethodPut, cpRoute+"/pager", string(g.raw), "If-Match", g.header.Get("ETag"))
			if p.status != http.StatusOK || p.body["changed"] != false || p.header.Get("ETag") != `"1"` {
				t.Fatalf("echo save: %d %s", p.status, p.raw)
			}
			if after := e.stored(t, "pager"); after != before {
				t.Errorf("integrations changed:\n%s\n%s", before, after)
			}
			if n := len(e.audits(t)); n != audits {
				t.Errorf("echo save wrote %d audit events", n-audits)
			}
		})
	}
}

// noWrites fails unless the database has no contact point, secret, data key or audit event.
func noWrites(t *testing.T, e *env) {
	t.Helper()
	for _, table := range []string{"contact_points", "secrets", "data_keys", "audit_events"} {
		if n := e.count(t, "SELECT count(*) FROM "+table); n != 0 {
			t.Errorf("%s has %d rows, want 0", table, n)
		}
	}
}

// TestContactPointInactiveSecret (ALR-062, T18-020): a secret the auth kind does not use is
// refused, never stored.
func TestContactPointInactiveSecret(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			const t1, p1, t2 = "inactive-token-T1", "inactive-pass-P1", "inactive-token-T2"
			cases := []struct {
				auth    map[string]any
				pointer string
			}{
				{map[string]any{"kind": "none", "token": value(t1)}, "/integrations/0/settings/auth/token"},
				{map[string]any{"kind": "bearer", "token": value("active-token-0123"), "password": value(p1)}, "/integrations/0/settings/auth/password"},
				{map[string]any{"kind": "basic", "username": "u", "password": value("active-pass-0123"), "token": value(t2)}, "/integrations/0/settings/auth/token"},
			}
			for i, tc := range cases {
				r := e.do(t, http.MethodPost, cpRoute, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/x"), "auth": tc.auth}).json(t))
				if r.status != http.StatusUnprocessableEntity || !contains(fields(r), tc.pointer+" secret.inactive") {
					t.Errorf("case %d: %d %v, want 422 %s secret.inactive", i, r.status, fields(r), tc.pointer)
				}
			}
			noWrites(t, e)
			for _, s := range []string{t1, p1, t2} {
				secretstest.AssertAbsent(t, []byte(s), e.dump(t)...)
			}
		})
	}
}

// TestContactPointReplaceAndClear (ALR-062): a new value replaces in place; a removed slot is
// cleared; a refused save changes nothing.
func TestContactPointReplaceAndClear(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/x"),
				"headers": []any{map[string]any{"name": "X-Team", "value": "sre"}, map[string]any{"name": "X-Key", "secretValue": value("xkey-old-0123456789")}},
				"signing": map[string]any{"secret": value("signing-0123456789")}}))
			keyRow := func() (string, string) {
				r := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT id::text, extract(epoch from rotated_at)::text FROM secrets WHERE field = 'a1.header.x-key'")
				if len(r) != 1 {
					return "", ""
				}
				return r[0][0], r[0][1]
			}
			id0, rot0 := keyRow()
			time.Sleep(10 * time.Millisecond)
			g := e.do(t, http.MethodGet, cpRoute+"/pager", "")
			var doc map[string]any
			_ = json.Unmarshal(g.raw, &doc)
			settings := doc["integrations"].([]any)[0].(map[string]any)["settings"].(map[string]any)
			settings["headers"].([]any)[1].(map[string]any)["secretValue"] = value("xkey-new-0123456789")
			b, _ := json.Marshal(doc)
			if p := e.do(t, http.MethodPut, cpRoute+"/pager", string(b), "If-Match", `"1"`); p.status != http.StatusOK || p.header.Get("ETag") != `"2"` {
				t.Fatalf("replace: %d %s", p.status, p.raw)
			}
			id1, rot1 := keyRow()
			if id1 != id0 || rot1 <= rot0 {
				t.Errorf("replace: id %s → %s, rotated_at %s → %s; want the same id and a later rotated_at", id0, id1, rot0, rot1)
			}
			settings["headers"].([]any)[1].(map[string]any)["secretValue"] = map[string]any{"set": true}
			settings["signing"] = nil
			b, _ = json.Marshal(doc)
			if p := e.do(t, http.MethodPut, cpRoute+"/pager", string(b), "If-Match", `"2"`); p.status != http.StatusOK || p.header.Get("ETag") != `"3"` {
				t.Fatalf("clear: %d %s", p.status, p.raw)
			}
			if n := e.count(t, "SELECT count(*) FROM secrets WHERE field = 'a1.signing.secret'"); n != 0 {
				t.Errorf("signing secret rows %d, want 0", n)
			}
			au := e.audits(t)
			if !strings.Contains(strings.Join(au, ","), "secret.replace,contact_point.update,secret.delete,contact_point.update") {
				t.Errorf("audit %v", au)
			}
			before, secretsBefore := e.stored(t, "pager"), e.count(t, "SELECT count(*) FROM secrets")
			settings["headers"].([]any)[1] = map[string]any{"name": "X-Renamed"}
			b, _ = json.Marshal(doc)
			r := e.do(t, http.MethodPut, cpRoute+"/pager", string(b), "If-Match", `"3"`)
			if r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/integrations/0/settings/headers/1/value contact.headers.value.invalid") {
				t.Errorf("rename without value: %d %v", r.status, fields(r))
			}
			if e.stored(t, "pager") != before || e.count(t, "SELECT count(*) FROM secrets") != secretsBefore ||
				e.count(t, "SELECT version FROM contact_points WHERE uid = 'pager'") != 3 {
				t.Error("a refused save changed the contact point or its secrets")
			}
		})
	}
}

// TestContactPointValidationWritesNothing (T18-020): a refused body writes no row, secret, data
// key or audit event, and its values appear nowhere.
func TestContactPointValidationWritesNothing(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			const plainURL = "http://hook.example.test/plain-0123456789"
			r := e.do(t, http.MethodPost, cpRoute, newCP("pager", 10, map[string]any{"url": value(plainURL),
				"headers": []any{map[string]any{"name": "Host", "value": "x"}}}).json(t))
			fs := fields(r)
			if r.status != http.StatusUnprocessableEntity || !contains(fs, "/integrations/0/settings/url contact.url.invalid") ||
				!contains(fs, "/integrations/0/settings/headers/0/name contact.headers.name.invalid") {
				t.Errorf("http url and Host: %d %v", r.status, fs)
			}
			r = e.do(t, http.MethodPost, cpRoute, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/x"),
				"auth": map[string]any{"kind": "bearer", "token": value("")}}).json(t))
			if r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/integrations/0/settings/auth/token secret.empty") {
				t.Errorf("empty token: %d %v", r.status, fields(r))
			}
			noWrites(t, e)
			secretstest.AssertAbsent(t, []byte(plainURL), e.dump(t)...)
		})
	}
}

// TestContactPointConcurrency (T11-005): of two saves with one If-Match, one wins.
func TestContactPointConcurrency(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/x")}))
			var wg sync.WaitGroup
			out := make([]resp, 2)
			for i := range out {
				wg.Add(1)
				go func() {
					defer wg.Done()
					b := newCP("pager", 10, map[string]any{"url": map[string]any{"set": true}})
					b.Name = "renamed " + strconv.Itoa(i)
					out[i] = e.do(t, http.MethodPut, cpRoute+"/pager", b.json(t), "If-Match", `"1"`)
				}()
			}
			wg.Wait()
			ok, stale := 0, 0
			for _, r := range out {
				switch r.status {
				case http.StatusOK:
					ok++
				case http.StatusConflict:
					if cur, _ := r.body["current"].(map[string]any); cur["version"] == 2.0 {
						stale++
					}
				}
			}
			if ok != 1 || stale != 1 {
				t.Errorf("answers %d/%s and %d/%s, want 200 and 409 stale with current.version 2", out[0].status, out[0].raw, out[1].status, out[1].raw)
			}
		})
	}
}

// TestContactPointDefaultUnique (T11-005): one default per organisation, also under concurrent
// creates; the loser writes nothing.
func TestContactPointDefaultUnique(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			a := newCP("a", 10, map[string]any{"url": value("https://hook.example.test/a")})
			a.IsDefault = true
			e.create(t, a)
			b := newCP("b", 10, map[string]any{"url": value("https://hook.example.test/b")})
			b.IsDefault = true
			r := e.do(t, http.MethodPost, cpRoute, b.json(t))
			if code, reason := errorOf(r); r.status != http.StatusConflict || code != "conflict" || reason != "default_taken" || r.body["current"] != nil {
				t.Errorf("second default: %d %s", r.status, r.raw)
			}
			// The default contact point is used by the built-in root (#635): its delete is confirmed.
			if d := e.deleteConfirmed(t, "a", `"1"`); d.status != http.StatusNoContent {
				t.Fatalf("delete a: %d %s", d.status, d.raw)
			}
			secretsBefore := e.count(t, "SELECT count(*) FROM secrets")
			urls := []string{"https://hook.example.test/concurrent-c-0123456789", "https://hook.example.test/concurrent-d-0123456789"}
			out := make([]resp, 2)
			var wg sync.WaitGroup
			for i, uid := range []string{"c", "d"} {
				wg.Add(1)
				go func() {
					defer wg.Done()
					x := newCP(uid, 10, map[string]any{"url": value(urls[i])})
					x.IsDefault = true
					out[i] = e.do(t, http.MethodPost, cpRoute, x.json(t))
				}()
			}
			wg.Wait()
			loser := -1
			for i, r := range out {
				if _, reason := errorOf(r); r.status == http.StatusConflict && reason == "default_taken" {
					loser = i
				}
			}
			if loser < 0 || out[1-loser].status != http.StatusCreated {
				t.Fatalf("concurrent defaults: %d %s / %d %s", out[0].status, out[0].raw, out[1].status, out[1].raw)
			}
			if n := e.count(t, "SELECT count(*) FROM contact_points WHERE is_default AND deleted_at IS NULL"); n != 1 {
				t.Errorf("%d defaults, want 1", n)
			}
			if n := e.count(t, "SELECT count(*) FROM secrets"); n != secretsBefore+1 {
				t.Errorf("secrets %d, want %d (the winner's only)", n, secretsBefore+1)
			}
			secretstest.AssertAbsent(t, []byte(urls[loser]), e.dump(t)...)
		})
	}
}

// TestContactPointStoreDisabled (T18-020): without a KEK reads and echo saves work and a set is
// refused with 503 secret_store_unconfigured, writing nothing.
func TestContactPointStoreDisabled(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/0123456789abcdef")}))
			srv := e.server(t, contacts.New(e.svcDB, secrets.New(e.svcDB, nil, e.logger), e.logger, true, nil))
			g := e.call(t, srv, http.MethodGet, cpRoute+"/pager", "")
			if g.status != http.StatusOK {
				t.Fatalf("get: %d %s", g.status, g.raw)
			}
			if p := e.call(t, srv, http.MethodPut, cpRoute+"/pager", string(g.raw), "If-Match", `"1"`); p.status != http.StatusOK || p.body["changed"] != false {
				t.Errorf("echo save: %d %s", p.status, p.raw)
			}
			before, audits := e.stored(t, "pager"), len(e.audits(t))
			set := newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/new-0123456789")})
			p := e.call(t, srv, http.MethodPut, cpRoute+"/pager", set.json(t), "If-Match", `"1"`)
			if code, reason := errorOf(p); p.status != http.StatusServiceUnavailable || code != "unavailable" || reason != "secret_store_unconfigured" {
				t.Errorf("set: %d %s", p.status, p.raw)
			}
			if e.stored(t, "pager") != before || len(e.audits(t)) != audits || e.count(t, "SELECT version FROM contact_points") != 1 {
				t.Error("a refused set wrote something")
			}
		})
	}
}

// TestContactPointTenancy (T11-003): another organisation sees and changes nothing.
func TestContactPointTenancy(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/x")}))
			before := storetest.QueryString(t, e.tdb.SuperURL, "SELECT row_to_json(x)::text FROM contact_points x")
			orgB, _ := core.NewOrgID()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-b', 'B')", uuid.UUID(orgB))
			srv := httptestServer(t, e, orgB)
			if l := e.call(t, srv, http.MethodGet, cpRoute, ""); l.status != http.StatusOK || len(l.body["items"].([]any)) != 0 {
				t.Errorf("B's list: %d %s", l.status, l.raw)
			}
			body := newCP("pager", 10, map[string]any{"url": map[string]any{"set": true}}).json(t)
			for _, x := range [][2]string{{http.MethodGet, cpRoute + "/pager"}, {http.MethodPut, cpRoute + "/pager"},
				{http.MethodDelete, cpRoute + "/pager"}, {http.MethodPost, cpRoute + "/pager/integrations/a1/test"}} {
				if r := e.call(t, srv, x[0], x[1], body, "If-Match", `"1"`); r.status != http.StatusNotFound {
					t.Errorf("B %s %s: %d %s, want 404", x[0], x[1], r.status, r.raw)
				}
			}
			if after := storetest.QueryString(t, e.tdb.SuperURL, "SELECT row_to_json(x)::text FROM contact_points x"); after != before {
				t.Errorf("A changed:\n%s\n%s", before, after)
			}
		})
	}
}

// TestContactPointShadowedSecrets (#600 review r1): a case-variant or duplicate member that would
// shadow a credential in a typed decode is refused; no form of the credential is kept anywhere.
func TestContactPointShadowedSecrets(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			const t1, u1, t2, u2 = "shadow-token-T1-0123", "https://hook.example.test/shadow-U1-0123", "shadow-token-T2-0123", "https://hook.example.test/shadow-U2-0123"
			pre := `{"name":"n","integrations":[{"uid":"a1","kind":"webhook","settings":`
			bodies := []string{
				pre + `{"url":{"value":"https://hook.example.test/x"},"Auth":{"kind":"bearer","token":{"value":"` + t1 + `"}},"auth":{"kind":"none"}}}]}`,
				pre + `{"url":{"value":"https://hook.example.test/x"},"URL":{"value":"` + u1 + `"}}}]}`,
				pre + `{"url":{"value":"https://hook.example.test/x"},"auth":{"kind":"bearer","token":{"value":"` + t2 + `"}},"auth":{"kind":"none"}}}]}`,
				pre + `{"url":{"Value":"` + u2 + `"}}}]}`,
			}
			for i, b := range bodies {
				if r := e.do(t, http.MethodPost, cpRoute, b); r.status != http.StatusUnprocessableEntity {
					t.Errorf("body %d: %d %s, want 422", i, r.status, r.raw)
				}
			}
			noWrites(t, e)
			e.create(t, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/0123456789abcdef")}))
			r := e.do(t, http.MethodPut, cpRoute+"/pager", strings.Replace(bodies[0], `"name":"n"`, `"uid":"pager","name":"n"`, 1), "If-Match", `"1"`)
			if r.status != http.StatusUnprocessableEntity || e.count(t, "SELECT version FROM contact_points") != 1 {
				t.Errorf("shadowed save: %d %s", r.status, r.raw)
			}
			for _, s := range []string{t1, u1, t2, u2} {
				secretstest.AssertAbsent(t, []byte(s), e.dump(t)...)
			}
		})
	}
}

// TestContactPointUnsupportedKind (#600 review r1): a stored integration of a kind this server
// does not have is shown without settings (no ref or status leaves) on read and in a stale 409,
// and removing it clears its secret rows.
func TestContactPointUnsupportedKind(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/0123456789abcdef"),
				"auth": map[string]any{"kind": "bearer", "token": value("token-0123456789")}}))
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,kind}', '"legacy"') WHERE uid = 'pager'`)
			check := func(what string, raw []byte, integ map[string]any) {
				t.Helper()
				if strings.Contains(string(raw), `"ref"`) || strings.Contains(string(raw), `"set"`) || integ["settings"] != nil || integ["unsupported"] != true {
					t.Errorf("%s: %s, want the integration unsupported without settings", what, raw)
				}
			}
			g := e.do(t, http.MethodGet, cpRoute+"/pager", "")
			if g.status != http.StatusOK {
				t.Fatalf("get: %d %s", g.status, g.raw)
			}
			check("get", g.raw, g.body["integrations"].([]any)[0].(map[string]any))
			stale := e.do(t, http.MethodPut, cpRoute+"/pager", `{"name":"n","integrations":[]}`, "If-Match", `"9"`)
			cur, _ := stale.body["current"].(map[string]any)
			if stale.status != http.StatusConflict || cur == nil {
				t.Fatalf("stale: %d %s", stale.status, stale.raw)
			}
			check("stale", stale.raw, cur["integrations"].([]any)[0].(map[string]any))
			if p := e.do(t, http.MethodPut, cpRoute+"/pager", `{"name":"n","integrations":[]}`, "If-Match", `"1"`); p.status != http.StatusOK || p.body["changed"] != true {
				t.Fatalf("remove: %d %s", p.status, p.raw)
			}
			if n := e.count(t, "SELECT count(*) FROM secrets"); n != 0 {
				t.Errorf("%d secret rows left, want 0", n)
			}
			if au := strings.Join(e.audits(t), ","); !strings.HasSuffix(au, "secret.delete,secret.delete,contact_point.update") {
				t.Errorf("audit %s", au)
			}
			if strings.Contains(storetest.QueryString(t, e.tdb.SuperURL, "SELECT diff::text FROM audit_events WHERE action = 'contact_point.update'"), `"ref"`) {
				t.Error("the update diff carries a ref")
			}
		})
	}
}

// TestContactPointNotUTF8 (#600 review r1): a secret whose raw bytes are not UTF-8 is refused at
// its slot; the stored secret and the version are unchanged.
func TestContactPointNotUTF8(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/x"),
				"auth": map[string]any{"kind": "bearer", "token": value("token-0123456789")}}))
			before := storetest.QueryString(t, e.tdb.SuperURL, "SELECT row_to_json(s)::text FROM secrets s WHERE field = 'a1.auth.token'")
			body := `{"name":"SRE pager","integrations":[{"uid":"a1","kind":"webhook","settings":{"url":{"set":true},` +
				`"auth":{"kind":"bearer","token":{"value":"tok-` + "\xff\xfe" + `-0123456789"}}}}]}`
			r := e.do(t, http.MethodPut, cpRoute+"/pager", body, "If-Match", `"1"`)
			if r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/integrations/0/settings/auth/token secret.not_utf8") {
				t.Errorf("save: %d %v", r.status, fields(r))
			}
			if after := storetest.QueryString(t, e.tdb.SuperURL, "SELECT row_to_json(s)::text FROM secrets s WHERE field = 'a1.auth.token'"); after != before ||
				e.count(t, "SELECT version FROM contact_points") != 1 {
				t.Error("a refused save changed the secret or the version")
			}
		})
	}
}

// TestContactPointReadSnapshot (#600 review r1): a GET's version and its secret statuses come
// from one snapshot, whatever commits between its two reads.
func TestContactPointReadSnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, op := range []string{"rotate", "delete"} {
				e := newEnv(t, c, envOpts{})
				e.create(t, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/first-0123456789")}))
				g0 := e.do(t, http.MethodGet, cpRoute+"/pager", "")
				url0 := g0.body["integrations"].([]any)[0].(map[string]any)["settings"].(map[string]any)["url"]
				var once sync.Once
				contacts.SetHooks(e.svc, contacts.Hooks{AfterRowRead: func() {
					once.Do(func() {
						var r resp
						if op == "rotate" {
							r = e.do(t, http.MethodPut, cpRoute+"/pager", newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/second-9876543210")}).json(t), "If-Match", `"1"`)
						} else {
							r = e.do(t, http.MethodDelete, cpRoute+"/pager", "", "If-Match", `"1"`)
						}
						if r.status >= 300 {
							t.Errorf("%s between the reads: %d %s", op, r.status, r.raw)
						}
					})
				}})
				g := e.do(t, http.MethodGet, cpRoute+"/pager", "")
				if g.status != http.StatusOK || g.header.Get("ETag") != `"1"` {
					t.Fatalf("%s: get %d %q", op, g.status, g.header.Get("ETag"))
				}
				url := g.body["integrations"].([]any)[0].(map[string]any)["settings"].(map[string]any)["url"]
				b0, _ := json.Marshal(url0)
				b1, _ := json.Marshal(url)
				if string(b0) != string(b1) {
					t.Errorf("%s: version 1 with url status %s, want %s", op, b1, b0)
				}
			}
		})
	}
}

// TestContactPointListProjection (#600 review r2): the list carries (uid, kind, disabled) per
// integration in order, projected in SQL: large settings do not inflate it.
func TestContactPointListProjection(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			headers := make([]any, 20)
			for i := range headers {
				headers[i] = map[string]any{"name": "X-H" + strconv.Itoa(i), "value": strings.Repeat("v", 4000)}
			}
			big := map[string]any{"url": value("https://hook.example.test/x"), "headers": headers}
			x := cp{UID: "pager", Name: "SRE pager", Integrations: []map[string]any{hook("b1", big), hook("a1", big)}}
			x.Integrations[1]["disabled"] = true
			e.create(t, x)
			l := e.do(t, http.MethodGet, cpRoute, "")
			if l.status != http.StatusOK || len(l.raw) > 1024 {
				t.Fatalf("list: %d, %d bytes", l.status, len(l.raw))
			}
			items := l.body["items"].([]any)
			integs := items[0].(map[string]any)["integrations"].([]any)
			b, _ := json.Marshal(integs)
			if string(b) != `[{"disabled":false,"kind":"webhook","uid":"b1"},{"disabled":true,"kind":"webhook","uid":"a1"}]` {
				t.Errorf("integrations %s", b)
			}
			// The generated query itself, before the store decodes it: its integration payload holds
			// the three summary fields only.
			var payloads []string
			err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				payloads, err = tx.ContactPointListPayloadsForTest(ctx)
				return err
			})
			if err != nil || len(payloads) != 1 {
				t.Fatalf("list payloads: %d, %v", len(payloads), err)
			}
			var payload []map[string]any
			if err := json.Unmarshal([]byte(payloads[0]), &payload); err != nil {
				t.Fatal(err)
			}
			for i, x := range payload {
				if got := strings.Join(slices.Sorted(maps.Keys(x)), ","); got != "disabled,kind,uid" {
					t.Errorf("integration %d of the query carries %s", i, got)
				}
			}
			if len(payloads[0]) > 256 {
				t.Errorf("the query's integration payload is %d bytes", len(payloads[0]))
			}
		})
	}
}

// TestContactPointExplicitNulls (#600 review r2): create and update with method:null,
// maxAlerts:null or auth:{} answer 422 at the member and write nothing; omitting them is fine.
func TestContactPointExplicitNulls(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			bad := map[string]any{"method": nil, "maxAlerts": nil, "auth": map[string]any{}}
			ptr := map[string]string{"method": "/method contact.method.invalid", "maxAlerts": "/maxAlerts contact.maxAlerts.invalid",
				"auth": "/auth/kind contact.auth.kind.invalid"}
			for k, v := range bad {
				r := e.do(t, http.MethodPost, cpRoute, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/x"), k: v}).json(t))
				if r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/integrations/0/settings"+ptr[k]) {
					t.Errorf("create %s: %d %v", k, r.status, fields(r))
				}
			}
			noWrites(t, e)
			e.create(t, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/x")}))
			for k, v := range bad {
				r := e.do(t, http.MethodPut, cpRoute+"/pager", newCP("pager", 10, map[string]any{"url": map[string]any{"set": true}, k: v}).json(t), "If-Match", `"1"`)
				if r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/integrations/0/settings"+ptr[k]) {
					t.Errorf("update %s: %d %v", k, r.status, fields(r))
				}
			}
			if e.count(t, "SELECT version FROM contact_points") != 1 {
				t.Error("a refused update wrote")
			}
		})
	}
}

// TestContactPointSchemaConformance (#600 review r3): every successful write of a varied set of
// settings, and the GET after it, conform to the OpenAPI response schemas (the harness checks
// every answer); empty enum values and inactive null secrets are refused before persistence.
func TestContactPointSchemaConformance(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			url := value("https://hook.example.test/0123456789abcdef")
			ok := []map[string]any{
				{"url": url},
				{"url": url, "method": "PUT", "maxAlerts": 10, "signing": nil, "tls": nil},
				{"url": url, "auth": map[string]any{"kind": "none"}},
				{"url": url, "auth": map[string]any{"kind": "basic", "username": "u", "password": value("pass-0123456789")}},
				{"url": url, "auth": map[string]any{"kind": "bearer", "token": value("token-0123456789")},
					"headers": []any{map[string]any{"name": "X-Team", "value": "sre"}, map[string]any{"name": "X-Key", "secretValue": value("k-0123")}},
					"signing": map[string]any{"secret": value("0123456789abcdef0123"), "header": "X-Sig"}, "tls": map[string]any{"serverName": "hook.example.test"}},
			}
			for i, s := range ok {
				uid := "cp" + strconv.Itoa(i)
				e.create(t, newCP(uid, 10, s))
				g := e.do(t, http.MethodGet, cpRoute+"/"+uid, "")
				p := e.do(t, http.MethodPut, cpRoute+"/"+uid, string(g.raw), "If-Match", `"1"`)
				if p.status != http.StatusOK {
					t.Errorf("echo save %d: %d %s", i, p.status, p.raw)
				}
				e.do(t, http.MethodGet, cpRoute+"/"+uid, "")
			}
			e.do(t, http.MethodGet, cpRoute, "")
			bad := map[string]map[string]any{
				"/method contact.method.invalid":       {"method": ""},
				"/auth/kind contact.auth.kind.invalid": {"auth": map[string]any{"kind": ""}},
				"/auth/token secret.inactive":          {"auth": map[string]any{"kind": "none", "token": nil}},
			}
			for want, extra := range bad {
				s := map[string]any{"url": url}
				for k, v := range extra {
					s[k] = v
				}
				if r := e.do(t, http.MethodPost, cpRoute, newCP("bad", 10, s).json(t)); r.status != http.StatusUnprocessableEntity ||
					!contains(fields(r), "/integrations/0/settings"+want) {
					t.Errorf("create %s: %d %v", want, r.status, fields(r))
				}
				s["url"] = map[string]any{"set": true}
				if r := e.do(t, http.MethodPut, cpRoute+"/cp0", newCP("cp0", 10, s).json(t), "If-Match", `"1"`); r.status != http.StatusUnprocessableEntity ||
					!contains(fields(r), "/integrations/0/settings"+want) {
					t.Errorf("update %s: %d %v", want, r.status, fields(r))
				}
			}
		})
	}
}

// TestContactPointTemplates (itest:contact-point-crud, #573 §3.3, ALR-064): templates are
// created, echoed and saved as canonical JSON; {} and null clear them (one version); an empty,
// oversized, unparsable or over-budget template is a 422 with its member's key.
func TestContactPointTemplates(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			body := newCP("tpl", 10, map[string]any{"url": value("https://hook.example.test/tpl")})
			raw := strings.TrimSuffix(body.json(t), "}") + `,"templates":{"title":"{{ .CommonLabels.team }} down","text":null}}`
			r := e.do(t, http.MethodPost, cpRoute, raw)
			if r.status != http.StatusCreated {
				t.Fatalf("create: %d %s", r.status, r.raw)
			}
			if tpl, _ := r.body["templates"].(map[string]any); len(tpl) != 1 || tpl["title"] != "{{ .CommonLabels.team }} down" {
				t.Errorf("create echo templates %v", r.body["templates"])
			}
			if s := storetest.QueryString(t, e.tdb.SuperURL, "SELECT templates::text FROM contact_points WHERE uid = 'tpl'"); s != `{"title": "{{ .CommonLabels.team }} down"}` {
				t.Errorf("stored %s", s)
			}
			g := e.do(t, http.MethodGet, cpRoute+"/tpl", "")
			if p := e.do(t, http.MethodPut, cpRoute+"/tpl", string(g.raw), "If-Match", `"1"`); p.status != http.StatusOK || p.body["changed"] != false {
				t.Errorf("echo save: %d %s", p.status, p.raw)
			}
			cleared := strings.Replace(string(g.raw), `"templates":{"title":"{{ .CommonLabels.team }} down"}`, `"templates":{}`, 1)
			p := e.do(t, http.MethodPut, cpRoute+"/tpl", cleared, "If-Match", `"1"`)
			if p.status != http.StatusOK || p.body["changed"] != true || p.header.Get("ETag") != `"2"` {
				t.Fatalf("clear: %d %s", p.status, p.raw)
			}
			cp, _ := p.body["contactPoint"].(map[string]any)
			if tpl, ok := cp["templates"].(map[string]any); !ok || len(tpl) != 0 {
				t.Errorf("cleared templates %v, want {}", cp["templates"])
			}
			if n := e.count(t, "SELECT count(*) FROM contact_points WHERE uid = 'tpl' AND templates IS NULL"); n != 1 {
				t.Errorf("cleared column is not NULL")
			}
			nulled := strings.Replace(cleared, `"templates":{}`, `"templates":null`, 1)
			if p := e.do(t, http.MethodPut, cpRoute+"/tpl", nulled, "If-Match", `"2"`); p.status != http.StatusOK || p.body["changed"] != false {
				t.Errorf("null on none: %d %s", p.status, p.raw)
			}
			for _, tc := range []struct {
				templates string
				want      []string
			}{
				{`{"title":"","text":"{{"}`, []string{"/templates/title contact.templates.title.invalid"}},
				{`{"title":"` + strings.Repeat("x", 16385) + `"}`, []string{"/templates/title contact.templates.title.invalid"}},
				{`{"text":"{{"}`, []string{"/templates/text contact.templates.text.invalid"}},
				{`{"title":"{{ .Foo","text":"{{ range 1000000000 }}x{{ end }}"}`,
					[]string{"/templates/text contact.templates.text.budget", "/templates/title contact.templates.title.invalid"}},
			} {
				bad := strings.Replace(cleared, `"templates":{}`, `"templates":`+tc.templates, 1)
				r := e.do(t, http.MethodPut, cpRoute+"/tpl", bad, "If-Match", `"2"`)
				if r.status != http.StatusUnprocessableEntity || strings.Join(fields(r), ",") != strings.Join(tc.want, ",") {
					t.Errorf("%.60s: %d %v, want 422 %v", tc.templates, r.status, fields(r), tc.want)
				}
			}
			if v := storetest.QueryString(t, e.tdb.SuperURL, "SELECT version::text FROM contact_points WHERE uid = 'tpl'"); v != "2" {
				t.Errorf("version %s after refused saves, want 2", v)
			}
		})
	}
}

// TestKindImmutable (itest:contact-point-crud, #574 §4.2): a save that keeps an integration's uid
// with another kind is refused at /integrations/<i>/kind (change kind = remove + new uid); the
// stored contact point is unchanged.
func TestKindImmutable(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			mail := map[string]any{"host": "smtp.example.test", "from": "alerts@example.test", "to": []any{"ops@example.test"}}
			e.create(t, cp{UID: "kinds", Name: "Kinds", Integrations: []map[string]any{{"uid": "m", "kind": "email", "settings": mail}}})
			before := e.stored(t, "kinds")
			body := cp{UID: "kinds", Name: "Kinds", Integrations: []map[string]any{hook("m", map[string]any{"url": value("https://hooks.example.test/x")})}}
			r := e.do(t, http.MethodPut, cpRoute+"/kinds", body.json(t), "If-Match", `"1"`)
			if r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/integrations/0/kind contact.integrations.kind.immutable") {
				t.Errorf("kind change: %d %s, want 422 at /integrations/0/kind", r.status, r.raw)
			}
			if after := e.stored(t, "kinds"); after != before {
				t.Errorf("stored integrations changed: %s", after)
			}
			// Remove and add under a new uid: accepted.
			body.Integrations = []map[string]any{hook("w", map[string]any{"url": value("https://hooks.example.test/x")})}
			if r := e.do(t, http.MethodPut, cpRoute+"/kinds", body.json(t), "If-Match", `"1"`); r.status != http.StatusOK {
				t.Errorf("a new uid: %d %s", r.status, r.raw)
			}
		})
	}
}

// TestContactPointInUse (R1-9, #575 §3.4): a contact point named by a policy version in
// [routed, head] or by a group's receiver reference cannot be deleted (409
// contact_point_in_use with the references); once nothing names it the delete succeeds. A
// delete racing a save that names the contact point: exactly one commits.
func TestContactPointInUse(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			pol := policy.NewService(policy.Options{DB: e.db})
			ctx := itestCtx(t)
			prc := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), Principal: core.LocalPrincipal, RequestID: "itest"}
			e.create(t, newCP("x", 5, map[string]any{"url": value("https://hook.example.test/x")}))
			if _, err := pol.Save(ctx, prc, 0, []byte(`{"routes":[{"receiver":"x"}]}`)); err != nil {
				t.Fatal(err)
			}
			dsp := storetest.OpenSession(t, e.tdb.SuperURL)
			dsp.String("SELECT set_config('pulsus.dispatcher', '2', false)")
			dsp.String(`INSERT INTO dispatch_state (org_id, enabled_at, policy_version) VALUES ($1, now(), 1) RETURNING 'ok'`, uuid.UUID(e.org))
			inUse := func(what string) {
				t.Helper()
				etag := e.do(t, http.MethodGet, cpRoute+"/x", "").header.Get("ETag")
				// A route that names x needs the confirmed delete first (#635); the trigger still refuses.
				r := e.deleteConfirmed(t, "x", etag)
				eb, _ := r.body["error"].(map[string]any)
				h, _ := eb["hint"].(map[string]any)
				if r.status != http.StatusConflict || h["reason"] != "contact_point_in_use" || h["refs"] == nil {
					t.Fatalf("%s: delete = %d %s, want 409 contact_point_in_use", what, r.status, r.raw)
				}
			}
			inUse("routed version 1")
			if _, err := pol.Save(ctx, prc, 1, []byte(`{"routes":[]}`)); err != nil {
				t.Fatal(err)
			}
			// A dispatcher at work (#771): without one, version 2 takes over at the delete.
			dsp.String(`UPDATE job_leases SET fencing = 5, expires_at = now() + interval '1 hour' WHERE job_key = $1 RETURNING 'ok'`, core.JobAlertingLeader)
			dsp.String(`UPDATE dispatch_state SET flush_progress_token = 5 WHERE org_id = $1 RETURNING 'ok'`, uuid.UUID(e.org))
			inUse("version 1 still routed, version 2 saved")
			dsp.String(`UPDATE dispatch_state SET policy_version = 2 WHERE org_id = $1 RETURNING 'ok'`, uuid.UUID(e.org))
			dsp.String(`INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, next_flush_at, created_at, fencing, receiver_ref, decided)
				VALUES ($1, sha256('g'::bytea), 'r', 'r1|x|{}', now(), now(), 0, 'x', true) RETURNING 'ok'`, uuid.UUID(e.org))
			inUse("a group holds x")
			dsp.String(`DELETE FROM notify_groups WHERE org_id = $1 RETURNING 'ok'`, uuid.UUID(e.org))
			etag := e.do(t, http.MethodGet, cpRoute+"/x", "").header.Get("ETag")
			if r := e.do(t, http.MethodDelete, cpRoute+"/x", "", "If-Match", etag); r.status != http.StatusNoContent {
				t.Fatalf("delete once nothing names x = %d %s", r.status, r.raw)
			}
			// A delete racing a save that names the contact point.
			for i := range 5 {
				uid := "race-" + string(rune('a'+i))
				e.create(t, newCP(uid, 5, map[string]any{"url": value("https://hook.example.test/" + uid)}))
				etag := e.do(t, http.MethodGet, cpRoute+"/"+uid, "").header.Get("ETag")
				head, err := pol.Get(ctx, prc)
				if err != nil {
					t.Fatal(err)
				}
				var wg sync.WaitGroup
				var del resp
				var saveErr error
				start := make(chan struct{})
				wg.Add(2)
				go func() {
					defer wg.Done()
					<-start
					del = e.do(t, http.MethodDelete, cpRoute+"/"+uid, "", "If-Match", etag)
				}()
				go func() {
					defer wg.Done()
					<-start
					_, saveErr = pol.Save(ctx, prc, head.Version, []byte(`{"routes":[{"receiver":"`+uid+`"}]}`))
				}()
				close(start)
				wg.Wait()
				deleted, saved := del.status == http.StatusNoContent, saveErr == nil
				if deleted == saved {
					t.Fatalf("race %d: delete %d, save %v; want exactly one to commit", i, del.status, saveErr)
				}
				if saved {
					if _, err := pol.Save(ctx, prc, head.Version+1, []byte(`{"routes":[]}`)); err != nil {
						t.Fatal(err)
					}
					dsp.String(`UPDATE dispatch_state SET policy_version = $2 WHERE org_id = $1 RETURNING 'ok'`, uuid.UUID(e.org), head.Version+2)
				}
			}
		})
	}
}

// TestContactPointSaveResolvesLibrary (itest:template-library, ALR-064, #628 §4.2): a save whose
// override calls a library template is checked against the stored library, on create and update.
func TestContactPointSaveResolvesLibrary(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			calling := cpTemplates(t, "lib", `{"text":"{{ template \"footer\" . }}"}`)
			want := "/templates/text contact.templates.text.invalid"
			if r := e.do(t, http.MethodPost, cpRoute, calling); r.status != http.StatusUnprocessableEntity || strings.Join(fields(r), ",") != want {
				t.Errorf("create before footer: %d %v, want 422 %s", r.status, fields(r), want)
			}
			e.create(t, newCP("lib", 10, map[string]any{"url": value("https://hook.example.test/lib")}))
			if r := e.do(t, http.MethodPut, cpRoute+"/lib", calling, "If-Match", `"1"`); r.status != http.StatusUnprocessableEntity || strings.Join(fields(r), ",") != want {
				t.Errorf("update before footer: %d %v, want 422 %s", r.status, fields(r), want)
			}
			e.createTemplate(t, "footer", `{{ define "footer" }}— on-call{{ end }}`)
			if r := e.do(t, http.MethodPut, cpRoute+"/lib", calling, "If-Match", `"1"`); r.status != http.StatusOK || r.body["changed"] != true {
				t.Errorf("update after footer: %d %s", r.status, r.raw)
			}
			other := cpTemplates(t, "lib2", `{"text":"{{ template \"footer\" . }}"}`)
			if r := e.do(t, http.MethodPost, cpRoute, other); r.status != http.StatusCreated {
				t.Errorf("create after footer: %d %s", r.status, r.raw)
			}
		})
	}
}

// TestTemplateLibraryDeleteRace (#628 §4.2): a contact point save holds the library shared from
// its read to its commit; a concurrent delete of what it calls waits, then sees the saved
// override and is refused.
func TestTemplateLibraryDeleteRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			tag := e.createTemplate(t, "footer", `{{ define "footer" }}— on-call{{ end }}`)
			read, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			contacts.SetHooks(e.svc, contacts.Hooks{AfterLibraryRead: func() {
				once.Do(func() {
					close(read)
					<-release
				})
			}})
			saved := make(chan resp, 1)
			go func() {
				saved <- e.do(t, http.MethodPost, cpRoute, cpTemplates(t, "racer", `{"text":"{{ template \"footer\" . }}"}`))
			}()
			select {
			case <-read:
			case <-time.After(30 * time.Second):
				t.Fatal("the save never read the library")
			}
			deleted := make(chan resp, 1)
			go func() { deleted <- e.do(t, http.MethodDelete, ntRoute+"/footer", "", "If-Match", tag) }()
			select {
			case r := <-deleted:
				t.Fatalf("the delete did not wait for the save: %d %s", r.status, r.raw)
			case <-time.After(500 * time.Millisecond):
			}
			close(release)
			if r := <-saved; r.status != http.StatusCreated {
				t.Fatalf("save: %d %s", r.status, r.raw)
			}
			r := <-deleted
			if reason, refs := refsOf(r); r.status != http.StatusConflict || reason != "template_in_use" || !reflect.DeepEqual(refs.ContactPoints, []string{"racer"}) {
				t.Errorf("delete: %d %s, want 409 template_in_use [racer]", r.status, r.raw)
			}
		})
	}
}

// TestContactInUseOwnerRef (#703 §3.1, itest:route-owner-of-origin): a retained owner-of-origin
// group whose fallback is x (receiver_ref @owner:x) keeps x from being deleted: the API answers 409
// contact_point_in_use, and a delete by any writer is refused PD409 by the trigger.
func TestContactInUseOwnerRef(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, newCP("x", 5, map[string]any{"url": value("https://hook.example.test/x")}))
			dsp := storetest.OpenSession(t, e.tdb.SuperURL)
			dsp.String("SELECT set_config('pulsus.dispatcher', '2', false)")
			dsp.String(`INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, next_flush_at, created_at, fencing, receiver_ref, decided)
				VALUES ($1, sha256('g'::bytea), 'r', 'r1|@owner:x|@incident=00000000-0000-0000-0000-000000000001', now(), now(), 0, '@owner:x', true)
				RETURNING 'ok'`, uuid.UUID(e.org))
			etag := e.do(t, http.MethodGet, cpRoute+"/x", "").header.Get("ETag")
			r := e.do(t, http.MethodDelete, cpRoute+"/x", "", "If-Match", etag)
			eb, _ := r.body["error"].(map[string]any)
			h, _ := eb["hint"].(map[string]any)
			if r.status != http.StatusConflict || h["reason"] != "contact_point_in_use" {
				t.Errorf("delete = %d %s, want 409 contact_point_in_use", r.status, r.raw)
			}
			_, err := dsp.Rows(`UPDATE contact_points SET deleted_at = now() WHERE org_id = $1 AND uid = 'x'`, uuid.UUID(e.org))
			if store.SQLState(err) != "PD409" {
				t.Errorf("a direct delete = %v, want PD409", err)
			}
			dsp.String(`DELETE FROM notify_groups WHERE org_id = $1 RETURNING 'ok'`, uuid.UUID(e.org))
			etag = e.do(t, http.MethodGet, cpRoute+"/x", "").header.Get("ETag")
			if r := e.do(t, http.MethodDelete, cpRoute+"/x", "", "If-Match", etag); r.status != http.StatusNoContent {
				t.Errorf("delete once nothing names x = %d %s", r.status, r.raw)
			}
		})
	}
}

// deleteConfirmed deletes the contact point; when routes use it (428 confirm_required, #635) it
// deletes again with the answer's digest.
func (e *env) deleteConfirmed(t *testing.T, uid, etag string) resp {
	t.Helper()
	r := e.do(t, http.MethodDelete, cpRoute+"/"+uid, "", "If-Match", etag)
	if r.status != http.StatusPreconditionRequired {
		return r
	}
	ub, _ := r.body["usedBy"].(map[string]any)
	digest, _ := ub["digest"].(string)
	if digest == "" {
		t.Fatalf("delete %s: 428 without a digest: %s", uid, r.raw)
	}
	return e.do(t, http.MethodDelete, cpRoute+"/"+uid+"?confirm="+digest, "", "If-Match", etag)
}

// TestManagedByIgnoredOnWrite (#763 §3.1): managedBy is read-only: a string is ignored, so a read
// body is a valid write body, and nothing is stored; another type is refused.
func TestManagedByIgnoredOnWrite(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, newCP("cp-m", 5, map[string]any{"url": value("https://hook.example.test/m")}))
			put := func(managed string) resp {
				return e.do(t, http.MethodPut, cpRoute+"/cp-m", `{"name":"SRE cp-m","managedBy":`+managed+
					`,"integrations":[{"uid":"a1","kind":"webhook","settings":{"url":{"keep":true}}}]}`, "If-Match", `"1"`)
			}
			if r := put(`1`); r.status != http.StatusUnprocessableEntity || !strings.Contains(string(r.raw), "contact.managedBy.invalid") {
				t.Errorf("managedBy 1: %d %s, want 422 contact.managedBy.invalid", r.status, r.raw)
			}
			if r := put(`"x"`); r.status != http.StatusOK {
				t.Errorf("managedBy x: %d %s, want 200", r.status, r.raw)
			}
			if m := storetest.QueryString(t, e.tdb.SuperURL, "SELECT coalesce(managed_by, '') FROM contact_points WHERE uid = 'cp-m'"); m != "" {
				t.Errorf("stored managed_by %q, want none", m)
			}
		})
	}
}
