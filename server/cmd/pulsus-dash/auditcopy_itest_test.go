//go:build itest

package main

import (
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:audit-export-only-when-configured (ENT-019, T19-011): without the option nothing is asked of the source and nothing is kept; with it a change is there within 10 s, in its tenant. A source that
// never answers doesn't hold the server's end up.
func TestAuditCopyOnlyWhenConfigured(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			hang := make(chan struct{})
			src := &pulsusfake.Logs{Answer: func(int, []pulsusfake.LogLine) pulsusfake.LogsAnswer {
				select {
				case <-hang:
					return pulsusfake.LogsAnswer{Hang: true}
				default:
					return pulsusfake.LogsAnswer{}
				}
			}}
			srv := httptest.NewServer(src)
			defer srv.Close()
			db, cfg, env := migratedDB(t, c, "audit_copy:\n  url: "+srv.URL+"\n  tenant: main\n  credentials_ref: env:COPY\n")
			change := func(s *served, title string) {
				t.Helper()
				if code, _, b := do(t, s, "POST", api+"/folders", []byte(`{"title":"`+title+`","parent":"root"}`)); code != 201 {
					t.Fatalf("a change: %d %s", code, b)
				}
			}
			off := startServe(t, cfg, env) // and COPY isn't set
			off.waitReady(t)
			change(off, "Before")
			time.Sleep(6 * time.Second)
			off.stop(t)
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_export_cursors"); n != 0 || len(src.Heads()) != 0 {
				t.Errorf("without the option: %d cursors, %d requests", n, len(src.Heads()))
			}
			env = append(env, "PULSUS_DASH_AUDIT_COPY_ENABLED=true")
			for _, args := range []string{"serve", "config check"} {
				if r := cli(t, cfg, env, nil, "", strings.Fields(args)...); r.code != 2 || !strings.Contains(r.stderr, "audit_copy.credentials_ref") {
					t.Errorf("%s without the credentials: %d %s", args, r.code, r.stderr)
				}
			}
			s := startServe(t, cfg, append(env, "COPY=writer:hunter2"))
			s.waitReady(t)
			waitUntil(t, 10*time.Second, "the copy's start", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_export_cursors") == 1
			})
			change(s, "Kitchen")
			waitUntil(t, 10*time.Second, "the line", func() bool { return len(src.Lines()) > 0 })
			line, head := src.Lines()[0], src.Heads()[0]
			if u, p, _ := (&http.Request{Header: head}).BasicAuth(); u != "writer" || p != "hunter2" || head.Get("X-Scope-OrgID") != "main" || line.Resource["service.name"] != "pulsus-dash-audit" || !strings.Contains(line.Body, `"name":"Kitchen"`) {
				t.Errorf("the line %+v with %v", line, head)
			}
			close(hang)
			change(s, "Cellar")
			waitUntil(t, 10*time.Second, "another request", func() bool { return len(src.Heads()) > 1 })
			begin := time.Now()
			s.stop(t)
			if took := time.Since(begin); took > 8*time.Second {
				t.Errorf("the server took %v to end", took)
			}
			if out := s.stderr.String(); strings.Contains(out, "hunter2") || strings.Contains(out, srv.URL) {
				t.Errorf("the log has the password or the address: %s", out)
			}
		})
	}
}

// copyFields is what a line may have (docs/operations/audit-copy.md).
var copyFields = strings.Fields("at who text owner id org action change who_kind who_id token token_id address kind name resource subject version values count facts facts_left_out has_diff request_id hash")

// copied holds the lines of the copy against every entry that there is by now: each is there once, and has what was written, and nothing that is masked.
func (e *auditEnv) copied(src *pulsusfake.Logs) {
	t := e.t
	entries := storetest.QueryRows(t, e.db.SuperURL, `SELECT encode(hash, 'hex'), jsonb_strip_nulls(jsonb_build_object('id', (extract(epoch FROM at) * 1000000)::bigint::text, 'org', org_id, 'action', action, 'who_kind', actor_kind, 'who_id', actor_id,
		'token_id', token_id, 'address', host(ip), 'kind', resource_kind, 'resource', resource_id, 'subject', subject_id, 'version', subject_version, 'request_id', request_id, 'has_diff', nullif(diff IS NOT NULL, false)))::text FROM audit_events ORDER BY at`)
	waitUntil(t, 60*time.Second, "the copy of every entry", func() bool { return len(src.Lines()) >= len(entries) })
	lines := map[string]map[string]any{}
	for _, l := range src.Lines() {
		var m map[string]any
		if err := json.Unmarshal([]byte(l.Body), &m); err != nil || len(l.Resource) != 1 {
			t.Fatalf("%v: %+v", err, l)
		}
		for k, v := range m {
			if !slices.Contains(copyFields, k) || v == nil || v == "" || v == false {
				t.Errorf("a line has %s: %v", k, v)
			}
		}
		for what, mark := range map[string]string{"an e-mail address": core.EmailPattern, "a password": regexp.QuoteMeta(adaPass) + "|" + regexp.QuoteMeta(benPass), "a token": tokenText.String(), "the address of a receiver": regexp.QuoteMeta(e.vars["hook"]), "a diff": `"op":`} {
			if regexp.MustCompile(mark).MatchString(l.Body) {
				t.Errorf("a line has %s: %s", what, l.Body)
			}
		}
		hash, _ := m["hash"].(string)
		if at, err := time.Parse(time.RFC3339Nano, m["at"].(string)); lines[hash] != nil || err != nil || !l.At.Equal(at) {
			t.Errorf("a line twice, or of another time than %v: %s", l.At, l.Body)
		}
		lines[hash] = m
	}
	named, owned := 0, 0
	for _, r := range entries {
		var want map[string]any
		if err := json.Unmarshal([]byte(r[1]), &want); err != nil {
			t.Fatal(err)
		}
		got := maps.Clone(lines[r[0]])
		if text, _ := got["text"].(string); text == "" || got["name"] != nil && !strings.HasSuffix(want["action"].(string), ".refused") && want["action"] != "session.open" && want["action"] != "session.close" && !strings.Contains(text, got["name"].(string)) {
			t.Errorf("%s of %v has the text %q", want["action"], got["name"], text)
		}
		if got["change"] != string(core.ChangeOf(want["action"].(string))) {
			t.Errorf("%s has the change %v", want["action"], got["change"])
		}
		if named++; got["name"] == nil {
			named--
		}
		if owned++; got["owner"] == nil {
			owned--
		}
		maps.DeleteFunc(got, func(k string, _ any) bool {
			return want[k] == nil && !slices.Contains([]string{"who_id", "has_diff", "version"}, k)
		})
		if !maps.EqualFunc(got, want, func(a, b any) bool { return a == b }) {
			t.Errorf("a line has\n%v, and the entry\n%v", got, want)
		}
	}
	if named == 0 || owned == 0 {
		t.Errorf("%d lines have a name, %d an owner", named, owned)
	}
	last := entries[len(entries)-1][0]
	if r := cli(t, e.cfg, e.env, nil, "", "audit", "check", "--expect", last); r.code != 0 || !strings.Contains(r.stdout, "The hash that you gave is") {
		t.Errorf("the check with a line's hash: %d %s %s", r.code, r.stdout, r.stderr)
	}
}
