//go:build itest

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// auditLines is the lines of the audit log among others, each in the form of a file's.
func auditLines(t *testing.T, text string) (out []map[string]any) {
	t.Helper()
	for l := range strings.Lines(text) {
		var m map[string]any
		if json.Unmarshal([]byte(l), &m) == nil && m["msg"] == "audit" {
			out = append(out, m)
		}
	}
	return out
}

// itest:audit-export-only-when-configured (ENT-019, T19-011): without the option no line is written and nothing is kept; with it a change has its line within 10 s, in the server's log in the form of its
// other lines, whatever the level, or in the file.
func TestAuditLinesOnlyWhenConfigured(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, env := migratedDB(t, c, "")
			change := func(s *served, title string) {
				t.Helper()
				if code, _, b := do(t, s, "POST", api+"/folders", []byte(`{"title":"`+title+`","parent":"root"}`)); code != 201 {
					t.Fatalf("a change: %d %s", code, b)
				}
			}
			off := startServe(t, cfg, env)
			off.waitReady(t)
			change(off, "Before")
			time.Sleep(6 * time.Second)
			off.stop(t)
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_line_cursors"); n != 0 || len(auditLines(t, off.stderr.String())) != 0 {
				t.Errorf("without the option: %d cursors, %s", n, off.stderr.String())
			}
			file := filepath.Join(t.TempDir(), "audit.log")
			for _, x := range []struct{ name, to, format string }{{"Attic", "stream", "json"}, {"Barn", "stream", "text"}, {"Cellar", file, "text"}} {
				s := startServe(t, cfg, append([]string{"PULSUS_DASH_LOG_LEVEL=error", "PULSUS_DASH_LOG_FORMAT=" + x.format, "PULSUS_DASH_LOG_AUDIT=" + x.to}, env...))
				s.waitReady(t)
				waitUntil(t, 10*time.Second, "the start", func() bool {
					return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_line_cursors") == 1
				})
				change(s, x.name)
				got := func() string {
					if x.to == file {
						b, _ := os.ReadFile(file) // #nosec G304 -- the test's own file
						return string(b)
					}
					return s.stderr.String()
				}
				waitUntil(t, 10*time.Second, "the line", func() bool { return strings.Contains(got(), "Made the folder "+x.name) })
				s.stop(t)
				if x.to == "stream" && x.format == "text" {
					if !strings.Contains(got(), ` who="Local user" text="Made the folder Barn" level=INFO msg=audit action=folder.create `) {
						t.Errorf("as logfmt: %s", got())
					}
				} else if lines := auditLines(t, got()); len(lines) != 1 || lines[0]["name"] != x.name || strings.Contains(got(), "Before") {
					t.Errorf("%s: %s", x.to, got())
				}
				if x.to == file && strings.Contains(s.stderr.String(), "Cellar") {
					t.Error("the line is in the server's log too")
				}
			}
		})
	}
}

// hungAudit is a log of the server that hangs at the first line of the audit log.
type hungAudit struct {
	lockedBuffer
	there, free chan struct{}
}

func (h *hungAudit) Write(b []byte) (int, error) {
	if bytes.Contains(b, []byte(`"msg":"audit"`)) {
		close(h.there)
		<-h.free
	}
	return h.lockedBuffer.Write(b)
}

// itest:audit-lines-hang-stop (ENT-019): a server whose writing of lines hangs ends all the same.
func TestAuditLinesHangStop(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			_, cfg, env := migratedDB(t, c, "log:\n  audit: stream\n")
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			out := &hungAudit{there: make(chan struct{}), free: make(chan struct{})}
			defer close(out.free)
			ready, done := make(chan string, 1), make(chan int, 1)
			go func() {
				done <- run(ctx, runEnv{Args: []string{"serve", "--api-only", "--config", cfg}, Environ: env, Stdout: &lockedBuffer{}, Stderr: out, Listener: ln, Ready: ready})
			}()
			s := &served{addr: <-ready}
			time.Sleep(time.Second) // the lines begin
			if code, _, b := do(t, s, "POST", api+"/folders", []byte(`{"title":"Attic","parent":"root"}`)); code != 201 {
				t.Fatalf("a change: %d %s", code, b)
			}
			<-out.there
			cancel()
			select {
			case code := <-done:
				if code != 0 {
					t.Errorf("it ends with %d: %s", code, out.String())
				}
			case <-time.After(15 * time.Second):
				t.Error("it doesn't end")
			}
		})
	}
}

// copyFields is what a line may have (docs/operations/audit-lines.md).
var copyFields = strings.Fields("time level msg who text owner id org action change who_kind who_id token token_id address kind name resource subject version values count facts has_diff request_id hash")

// copied holds the lines in the file against every entry that there is by now: each is there once, and has what was written, and nothing that is masked.
func (e *auditEnv) copied(file string) {
	t := e.t
	entries := storetest.QueryRows(t, e.db.SuperURL, `SELECT encode(hash, 'hex'), jsonb_strip_nulls(jsonb_build_object('id', (extract(epoch FROM at) * 1000000)::bigint::text, 'org', org_id, 'action', action, 'who_kind', actor_kind, 'who_id', actor_id,
		'token_id', token_id, 'address', host(ip), 'kind', resource_kind, 'resource', resource_id, 'subject', subject_id, 'version', subject_version, 'request_id', request_id, 'has_diff', nullif(diff IS NOT NULL, false)))::text FROM audit_events ORDER BY at`)
	read := func() string {
		b, _ := os.ReadFile(file) // #nosec G304 -- the test's own file
		return string(b)
	}
	waitUntil(t, 60*time.Second, "a line of every entry", func() bool { return strings.Count(read(), "\n") >= len(entries) })
	lines := map[string]map[string]any{}
	for l := range strings.Lines(read()) {
		var m map[string]any
		if err := json.Unmarshal([]byte(l), &m); err != nil || m["level"] != "INFO" || m["msg"] != "audit" || len(l) > 15<<10 {
			t.Fatalf("%v: %s", err, l)
		}
		for k, v := range m {
			if !slices.Contains(copyFields, k) || v == nil || v == "" || v == false {
				t.Errorf("a line has %s: %v", k, v)
			}
		}
		for what, mark := range map[string]string{"an e-mail address": core.EmailPattern, "a password": regexp.QuoteMeta(adaPass) + "|" + regexp.QuoteMeta(benPass), "a token": tokenText.String(), "the address of a receiver": regexp.QuoteMeta(e.vars["hook"]), "a diff": `"op":`} {
			if regexp.MustCompile(mark).MatchString(l) {
				t.Errorf("a line has %s: %s", what, l)
			}
		}
		hash, _ := m["hash"].(string)
		if at, err := time.Parse(time.RFC3339Nano, m["time"].(string)); lines[hash] != nil || err != nil || m["id"] != strconv.FormatInt(at.UnixMicro(), 10) {
			t.Errorf("a line twice, or of another time than its id: %s", l)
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
