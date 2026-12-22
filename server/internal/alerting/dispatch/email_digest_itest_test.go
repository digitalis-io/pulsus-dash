//go:build itest

package dispatch

import (
	"io"
	"mime/quotedprintable"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestEmailDigestMode (itest:email-digest, ALR-055, ALR-060): an email integration in digest mode
// for SEV4 every hour mails a SEV2 notification at once, coalesces the SEV4 one and its
// resolution 10 minutes later (two schedule rows), and at T+1 h sends one unthreaded mail,
// "Digest: 2 notifications", with both members numbered and an <h3> each. Admission and the
// schedule run on the leader's clock; no send limit is involved.
func TestEmailDigestMode(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
			e.cp(t, e.org, "mail", true, func(c *notifytest.ContactPoint) {
				c.Hook = notifytest.Hook{Kind: "email", Email: map[string]any{"host": "127.0.0.1", "port": int(srv.Port), "security": "none",
					"from": "alerts@example.test", "to": []any{"ops@example.test"},
					"digest": map[string]any{"severities": []any{"SEV4"}, "intervalSeconds": 3600}}}
			})
			e.activate(t)
			sev2 := e.rule(t, e.org, "sev2", map[string]any{"severity": "SEV2"})
			sev4 := e.rule(t, e.org, "sev4", map[string]any{"severity": "SEV4"})
			// A 5-minute group interval: the resolution at T+600 s is decided at the deadline T+600.2 s.
			d, err := New(Options{DB: e.db, Clock: e.clock.Now, PublicURL: "https://dash.example.test", JobLifetime: 24 * time.Hour,
				Timing: Timing{GroupWait: 200 * time.Millisecond, GroupInterval: 5 * time.Minute, RepeatInterval: 4 * time.Hour}, Logger: e.logger, Budget: passBudget})
			if err != nil {
				t.Fatal(err)
			}
			w := e.leader(t)
			t0 := e.clock.Now()
			e.clock.Set(t0)
			e.fire(t, e.org, sev2, sev4)
			e.passAt(t, d, w, t0.Add(200*time.Millisecond))
			mails := srv.WaitData(t, 1, 15*time.Second)
			if !strings.Contains(string(mails[0]), "sev2") {
				t.Errorf("the first mail is not the SEV2 notification")
			}
			e.emit(t, e.org, sev4, 1, "resolved", t0.Add(600*time.Second), time.Time{})
			e.passAt(t, d, w, t0.Add(600*time.Second+200*time.Millisecond))
			if n := e.coalesced(t, e.org, "schedule"); n != 2 {
				t.Errorf("schedule rows %d, want 2", n)
			}
			if n := len(srv.Data()); n != 1 {
				t.Fatalf("%d mails before the digest's time, want 1", n)
			}
			e.passAt(t, d, w, t0.Add(3600*time.Second+200*time.Millisecond))
			mails = srv.WaitData(t, 2, 15*time.Second)
			raw, _ := io.ReadAll(quotedprintable.NewReader(strings.NewReader(string(mails[1]))))
			m := string(raw)
			for _, want := range []string{"Subject: Digest: 2 notifications", "[1/2]", "[2/2]"} {
				if !strings.Contains(m, want) {
					t.Errorf("digest mail lacks %q:\n%s", want, m)
				}
			}
			if strings.Contains(m, "In-Reply-To") || strings.Count(m, "<h3>") != 2 {
				t.Errorf("digest mail threaded or without two <h3>:\n%s", m)
			}
		})
	}
}
