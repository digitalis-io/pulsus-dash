//go:build itest

package notify_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The email integration's delivery itests (itest:email-delivery, #574): the worker, the real
// secret store and notifytest.SMTPServer on loopback (the test organisation's exception).

// emailHook is an email integration to srv with security, its CA trusted, and extra settings.
func emailHook(srv *notifytest.SMTPServer, security string, extra map[string]any) notifytest.Hook {
	s := map[string]any{"host": notifytest.SMTPName, "port": int(srv.Port), "security": security, "from": "alerts@example.test",
		"to": []any{"ops@example.test"}}
	if security != "none" {
		s["tls"] = map[string]any{"caCertPem": srv.CAPEM}
	}
	for k, v := range extra {
		if v == nil {
			delete(s, k)
			continue
		}
		s[k] = v
	}
	if a, ok := s["auth"].(map[string]any); ok {
		// As the API's save records it (BindSecrets): the password is bound to this relay.
		b, _ := json.Marshal(s)
		id, _ := email.RelayIdentity(b)
		bound := map[string]any{"relay": id}
		for k, v := range a {
			bound[k] = v
		}
		s["auth"] = bound
	}
	return notifytest.Hook{Kind: "email", Email: s}
}

// emailJob seeds a contact point with hook and enqueues a firing email job for it.
func (e *env) emailJob(t *testing.T, org core.OrgID, hook notifytest.Hook, retries int, j notifytest.Job) (uuid.UUID, [32]byte) {
	t.Helper()
	cp := notifytest.SeedContactPoint(t, e.db, e.sec, org, notifytest.ContactPoint{Retries: retries, Hook: hook, TimeoutSeconds: 10})
	if j.Notification.V == 0 {
		j.Notification = notifytest.Fixture(1)
	}
	j.IntegrationKind = "email"
	if j.MaxAttempts == 0 {
		j.MaxAttempts = int64(retries + 1)
	}
	return notifytest.Enqueue(t, e.db, org, cp, j)
}

// mimeSuffix is the stored body after its envelope frame.
func mimeSuffix(t *testing.T, body []byte) []byte {
	t.Helper()
	_, m, ok := bytes.Cut(body, []byte("\r\n\r\n"))
	if !ok || !bytes.HasPrefix(body, []byte("PULSUS-ENVELOPE 1\r\n")) {
		t.Fatalf("stored body has no frame: %.120q", body)
	}
	return m
}

// onAt answers at point at of connection conn with step; every other point is the default.
func onAt(conn int, at string, step notifytest.SMTPStep) func(int, string) notifytest.SMTPStep {
	return func(c int, a string) notifytest.SMTPStep {
		if c == conn && a == at {
			return step
		}
		return notifytest.SMTPStep{}
	}
}

func statusesOf(rows []row) string {
	var out []string
	for _, r := range rows {
		out = append(out, r.status+"/"+r.class+"/"+r.code)
	}
	return strings.Join(out, " ")
}

// TestEmailTLSTransient (R2-2): an implicit-TLS handshake that stalls past the 5 s cap is a
// retryable timeout, a reset during the STARTTLS handshake a retryable connection_reset, both then
// delivered; an untrusted certificate is a permanent tls failure after one attempt.
func TestEmailTLSTransient(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			stall := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS,
				On: onAt(1, "HANDSHAKE", notifytest.SMTPStep{Stall: 6 * time.Second})})
			reset := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPStartTLS,
				On: onAt(1, "HANDSHAKE", notifytest.SMTPStep{Drop: true})})
			badCA := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPStartTLS})
			a, _ := e.emailJob(t, e.org, emailHook(stall, "tls", nil), 3, notifytest.Job{})
			b, _ := e.emailJob(t, e.org, emailHook(reset, "starttls", nil), 3, notifytest.Job{})
			cc, _ := e.emailJob(t, e.org, emailHook(badCA, "starttls", map[string]any{"tls": nil}), 3, notifytest.Job{})
			e.start(t, wopts{})
			for _, id := range []uuid.UUID{a, b, cc} {
				waitFor(t, 60*time.Second, "the email jobs", e.done(t, id))
			}
			if got := statusesOf(e.rows(t, a)); got != "retrying/timeout/NULL delivered/NULL/250" {
				t.Errorf("stalled handshake: %s", got)
			}
			if got := statusesOf(e.rows(t, b)); got != "retrying/connection_reset/NULL delivered/NULL/250" {
				t.Errorf("reset handshake: %s", got)
			}
			if got := statusesOf(e.rows(t, cc)); got != "failed/tls/NULL" {
				t.Errorf("untrusted certificate: %s", got)
			}
			if n := len(badCA.Data()); n != 0 {
				t.Errorf("%d messages through an untrusted relay", n)
			}
		})
	}
}

// TestEmailDelivery (itest:email-delivery, ALR-055, T16-038): over STARTTLS with AUTH PLAIN (the
// longest credentials, the response after 334, never on the command line), one RCPT per mailbox
// (local parts compared exactly, a quoted one quoted), and the MIME suffix as DATA, dot lines
// unstuffed by the relay to the stored bytes; the attempt's payload hash is the DATA's.
func TestEmailDelivery(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPStartTLS})
			user, pass := strings.Repeat("u", 256), strings.Repeat("p", 1024)
			hook := emailHook(srv, "starttls", map[string]any{"to": []any{"Ops@example.test", "ops@example.test", `"a,b"@example.test`},
				"auth": map[string]any{"username": user}})
			hook.SMTPPassword = pass
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Hook: hook, Templates: `{"text":".\n.next\nend"}`})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), IntegrationKind: "email"})
			e.start(t, wopts{})
			waitFor(t, 60*time.Second, "the email job", e.done(t, id))
			j := e.job(t, id)
			if j.status != "delivered" {
				t.Fatalf("job %s %q", j.status, j.lastErr)
			}
			sess := srv.Sessions()
			if len(sess) != 1 {
				t.Fatalf("%d sessions", len(sess))
			}
			lines := strings.Join(sess[0].Lines, "\n")
			tlsAt, authAt := strings.Index(lines, "<TLS>"), strings.Index(lines, "\nAUTH PLAIN\nauth-response ")
			if tlsAt < 0 || authAt < tlsAt {
				t.Fatalf("no AUTH PLAIN after TLS: %.400q", lines)
			}
			resp := strings.SplitN(lines[authAt+len("\nAUTH PLAIN\nauth-response "):], "\n", 2)[0]
			if dec, err := base64.StdEncoding.DecodeString(resp); err != nil || string(dec) != "\x00"+user+"\x00"+pass {
				t.Errorf("the AUTH PLAIN response does not decode to the credentials (%v)", err)
			}
			var rcpt []string
			for _, l := range sess[0].Commands() {
				if strings.HasPrefix(l, "RCPT TO:") {
					rcpt = append(rcpt, l)
				}
			}
			if strings.Join(rcpt, "|") != `RCPT TO:<Ops@example.test>|RCPT TO:<ops@example.test>|RCPT TO:<"a,b"@example.test>` {
				t.Errorf("RCPT %v", rcpt)
			}
			mime := mimeSuffix(t, j.body)
			if len(sess[0].Data) != 1 || !bytes.Equal(sess[0].Data[0], mime) {
				t.Fatalf("DATA is not the stored MIME suffix")
			}
			if bytes.Contains(sess[0].Data[0], []byte("PULSUS-ENVELOPE")) || !bytes.Contains(mime, []byte("\r\n.\r\n.next\r\n")) {
				t.Errorf("DATA carries the frame, or the dot lines are not in the message")
			}
			sum := sha256.Sum256(sess[0].Data[0])
			if rows := e.rows(t, id); len(rows) != 1 || rows[0].hash != hex.EncodeToString(sum[:]) || rows[0].code != "250" {
				t.Errorf("rows %+v, want delivered 250 with the DATA's hash", rows)
			}
		})
	}
}

// TestEmailUnknownOutcomeSameMessageID (acceptance 3, ADR-0074): a reply lost after the DATA
// terminator is retried, and a worker lost after the send is resent at the next claim; both send
// the stored bytes again, so the relay sees one Message-ID twice.
func TestEmailUnknownOutcomeSameMessageID(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			lost := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{On: onAt(1, "DOT", notifytest.SMTPStep{Drop: true})})
			a, _ := e.emailJob(t, e.org, emailHook(lost, "none", nil), 3, notifytest.Job{})
			w := e.start(t, wopts{})
			waitFor(t, 60*time.Second, "the lost reply's job", e.done(t, a))
			w.stop()
			if d := lost.Data(); len(d) != 2 || !bytes.Equal(d[0], d[1]) {
				t.Errorf("lost reply: %d messages, want 2 equal", len(d))
			}
			if got := statusesOf(e.rows(t, a)); got != "retrying/connection_reset/NULL delivered/NULL/250" {
				t.Errorf("lost reply rows: %s", got)
			}

			crash := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{})
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3, TimeoutSeconds: 1, Hook: emailHook(crash, "none", nil)})
			b, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), IntegrationKind: "email", TimeoutMs: 1000, MaxAttempts: 4})
			var first *running
			first = e.start(t, wopts{workers: 1, at: killAt(notify.HookAfterSend, 1, func() { first.kill() })})
			waitFor(t, 30*time.Second, "the first send", func() bool { return len(crash.Data()) == 1 })
			e.start(t, wopts{})
			waitFor(t, claimWait, "the resent job", e.done(t, b))
			d := crash.Data()
			if len(d) != 2 || !bytes.Equal(d[0], d[1]) {
				t.Fatalf("crash: %d messages, want 2 equal", len(d))
			}
			ids := map[string]bool{}
			for _, m := range d {
				for _, l := range strings.Split(string(m), "\r\n") {
					if strings.HasPrefix(l, "Message-ID: ") {
						ids[l] = true
					}
				}
			}
			if len(ids) != 1 {
				t.Errorf("Message-IDs %v, want one", ids)
			}
			if rows := e.rows(t, b); len(rows) != 2 || rows[0].status != "unknown" || rows[1].status != "delivered" {
				t.Errorf("crash rows %+v, want unknown then delivered", rows)
			}
		})
	}
}

// TestEmailRefusals (T16-014, T18-021): RCPT 451 is retried; a 550 to the second RCPT fails with
// no DATA; AUTH 535 fails; STARTTLS missing with auth fails locally before AUTH; a relay on
// loopback without the organisation's exception is refused before any connection.
func TestEmailRefusals(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			auth := map[string]any{"username": "relay"}
			busy := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{On: onAt(1, "RCPT", notifytest.SMTPStep{Reply: "451 4.3.0 try later"})})
			var rcpts atomic.Int32
			second := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{On: func(_ int, at string) notifytest.SMTPStep {
				if at == "RCPT" && rcpts.Add(1) == 2 {
					return notifytest.SMTPStep{Reply: "550 5.1.1 no such mailbox"}
				}
				return notifytest.SMTPStep{}
			}})
			badAuth := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS,
				On: onAt(1, "AUTH-RESPONSE", notifytest.SMTPStep{Reply: "535 5.7.8 bad credentials"})})
			noTLS := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{})
			refused := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{})
			ha := emailHook(badAuth, "tls", map[string]any{"auth": auth})
			ha.SMTPPassword = "pw"
			hn := emailHook(noTLS, "starttls", map[string]any{"auth": auth})
			hn.SMTPPassword = "pw"
			jobs := map[string]uuid.UUID{}
			jobs["451"], _ = e.emailJob(t, e.org, emailHook(busy, "none", nil), 3, notifytest.Job{})
			jobs["550"], _ = e.emailJob(t, e.org, emailHook(second, "none", map[string]any{"to": []any{"ops@example.test", "lead@example.test"}}), 3, notifytest.Job{})
			jobs["535"], _ = e.emailJob(t, e.org, ha, 3, notifytest.Job{})
			jobs["starttls"], _ = e.emailJob(t, e.org, hn, 3, notifytest.Job{})
			jobs["refused"], _ = e.emailJob(t, e.newOrg(t), emailHook(refused, "none", nil), 3, notifytest.Job{})
			e.start(t, wopts{})
			for name, id := range jobs {
				waitFor(t, 60*time.Second, name, e.done(t, id))
			}
			want := map[string]string{"451": "retrying/smtp_reply/451 delivered/NULL/250", "550": "failed/smtp_reply/550", "535": "failed/smtp_reply/535",
				"starttls": "failed/smtp_reply/NULL", "refused": "failed/internal/NULL"}
			for name, id := range jobs {
				if got := statusesOf(e.rows(t, id)); got != want[name] {
					t.Errorf("%s: %s, want %s", name, got, want[name])
				}
			}
			if rows := e.rows(t, jobs["starttls"]); len(rows) != 1 || rows[0].err != "send failed: SMTP send stopped (starttls_unavailable)" {
				t.Errorf("starttls rows %+v", rows)
			}
			if rows := e.rows(t, jobs["refused"]); len(rows) != 1 || rows[0].reason != "denied_cidr" {
				t.Errorf("refused rows %+v, want the denied_cidr refusal", rows)
			}
			if n := len(second.Data()); n != 0 {
				t.Errorf("%d messages after a refused RCPT", n)
			}
			for _, s := range noTLS.Sessions() {
				for _, l := range s.Commands() {
					if strings.HasPrefix(l, "AUTH") {
						t.Error("AUTH sent without TLS")
					}
				}
			}
			if refused.Conns() != 0 {
				t.Errorf("%d connections to a refused relay", refused.Conns())
			}
		})
	}
}

// TestKindEditBetweenAttempts (ADR-0074, ADR-0076): an email job whose integration is swapped for
// a webhook under another uid between attempts fails integration removed and nothing reaches the
// webhook; an older writer switching a live default integration's kind in place bumps the route
// revision (the lineage is retired), and a job enqueued for the old kind fails integration kind
// changed.
func TestKindEditBetweenAttempts(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			hook := newReceiver(t, status(200))
			var cpID uuid.UUID
			var swapped sync.Once
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{On: func(conn int, at string) notifytest.SMTPStep {
				if conn == 1 && at == "RCPT" {
					// The API's save, between the attempts: uid hook (email) removed, webhook h added.
					swapped.Do(func() {
						storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET integrations = jsonb_build_array(jsonb_build_object('uid', 'h',
							'kind', 'webhook', 'disabled', false, 'settings', jsonb_build_object('url', jsonb_build_object('ref', gen_random_uuid()::text))))
							WHERE id = $1`, cpID)
					})
					return notifytest.SMTPStep{Reply: "451 4.3.0 try later"}
				}
				return notifytest.SMTPStep{}
			}})
			cpID = notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3, Default: true, Hook: emailHook(srv, "none", nil)})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cpID, notifytest.Job{Notification: notifytest.Fixture(1), IntegrationKind: "email"})
			w := e.start(t, wopts{})
			waitFor(t, 60*time.Second, "the email job", e.done(t, id))
			w.stop()
			if j := e.job(t, id); j.status != "failed" || j.lastErr != "integration removed" {
				t.Errorf("job %s %q, want failed integration removed", j.status, j.lastErr)
			}
			if got := statusesOf(e.rows(t, id)); got != "retrying/smtp_reply/451" {
				t.Errorf("rows %s", got)
			}
			if hook.count() != 0 || srv.Conns() != 1 {
				t.Errorf("%d webhook requests and %d SMTP connections, want 0 and 1", hook.count(), srv.Conns())
			}

			// An older writer switches the live default's integration h to email in place.
			web := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 0, Default: false,
				Hook: notifytest.Hook{URL: hook.URL + "/hook"}})
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET is_default = false WHERE id = $1", cpID)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET is_default = true WHERE id = $1", web)
			old, _ := notifytest.Enqueue(t, e.db, e.org, web, notifytest.Job{Notification: notifytest.Fixture(1), IntegrationKind: "webhook"})
			rev := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT revision FROM notify_route_state WHERE org_id = $1", uuid.UUID(e.org))
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,kind}', '"email"') WHERE id = $1`, web)
			if got := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT revision FROM notify_route_state WHERE org_id = $1", uuid.UUID(e.org)); got != rev+1 {
				t.Errorf("route revision %d after a kind switch, want %d", got, rev+1)
			}
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the old-kind job", e.done(t, old))
			if j := e.job(t, old); j.status != "failed" || j.lastErr != "integration kind changed" {
				t.Errorf("old-kind job %s %q, want failed integration kind changed", j.status, j.lastErr)
			}
			if hook.count() != 0 {
				t.Errorf("%d webhook requests, want 0", hook.count())
			}
		})
	}
}

// TestKindBackfillUIDReuse (R1-1): jobs enqueued by a schema-15 writer in two organisations read
// integration_kind webhook after migration 16 (the column's constant default, no rewrite); when
// the uid of a retrying one is then reused by a Slack integration, the job fails integration kind
// changed and the Slack receiver gets nothing.
func TestKindBackfillUIDReuse(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnvAt(t, c, storetest.AheadFS(t, 15))
			// The audit write of this release names columns of migrations 51, 57 and 59; they are gone again before the migrations.
			storetest.Exec(t, e.tdb.SuperURL, "ALTER TABLE audit_events ADD COLUMN token_id uuid, ADD COLUMN subject_id uuid, ADD COLUMN subject_version bigint")
			storetest.Exec(t, e.tdb.SuperURL, "ALTER TABLE audit_chain_heads ADD COLUMN new_since timestamptz")
			other := e.newOrg(t)
			slackRC, otherRC := newReceiver(t, status(200)), newReceiver(t, status(200))
			var cpID uuid.UUID
			var swapped sync.Once
			slackCP := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Hook: notifytest.Hook{Kind: "slack", URL: slackRC.URL + "/services/x"}})
			hook := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
				// The save that removes uid hook and then adds a Slack integration under the same uid.
				swapped.Do(func() {
					storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET integrations = '[]'::jsonb WHERE id = $1`, cpID)
					storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET integrations = (SELECT integrations FROM contact_points WHERE id = $2)
						WHERE id = $1`, cpID, slackCP)
				})
				w.WriteHeader(http.StatusServiceUnavailable)
			})
			cpID = notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3, Hook: notifytest.Hook{URL: hook.URL + "/hook"}})
			cpOther := notifytest.SeedContactPoint(t, e.db, e.sec, other, notifytest.ContactPoint{Retries: 3, Hook: notifytest.Hook{URL: otherRC.URL + "/other"}})
			// A schema-15 writer's jobs: no integration_kind.
			var ids []uuid.UUID
			for _, x := range []struct {
				org core.OrgID
				cp  uuid.UUID
			}{{e.org, cpID}, {other, cpOther}} {
				id := uuid.New()
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, kind,
					due_at, max_attempts, timeout_ms, expires_at, fencing, payload)
					VALUES ($1, $2, sha256(convert_to($4::text, 'UTF8')), $3, 'hook', 0, 'notification', now() + interval '1 hour', 4, 10000, now() + interval '1 day', 1,
					'{"v":1,"groupKey":"g","status":"firing","routeId":"r","reason":"first","routePath":["r"],"groupLabels":{},"commonLabels":{},"commonAnnotations":{},"alerts":[]}'::jsonb)`,
					uuid.UUID(x.org), id, x.cp, id.String())
				ids = append(ids, id)
			}
			storetest.Exec(t, e.tdb.SuperURL, "ALTER TABLE audit_events DROP COLUMN token_id, DROP COLUMN subject_id, DROP COLUMN subject_version")
			storetest.Exec(t, e.tdb.SuperURL, "ALTER TABLE audit_chain_heads DROP COLUMN new_since")
			if _, err := e.migrate(t); err != nil {
				t.Fatalf("migrate to 16: %v", err)
			}
			for _, id := range ids {
				if k := storetest.QueryString(t, e.tdb.SuperURL, "SELECT integration_kind FROM delivery_jobs WHERE id = $1", id); k != "webhook" {
					t.Errorf("job %v reads integration_kind %q, want webhook", id, k)
				}
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET due_at = now() WHERE id = $1", ids[0])
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the reused uid's job", e.done(t, ids[0]))
			if j := e.job(t, ids[0]); j.status != "failed" || j.lastErr != "integration kind changed" {
				t.Errorf("job %s %q, want failed integration kind changed", j.status, j.lastErr)
			}
			if got := statusesOf(e.rows(t, ids[0])); got != "retrying/http_status/503" {
				t.Errorf("rows %s, want one 503", got)
			}
			if slackRC.count() != 0 || otherRC.count() != 0 {
				t.Errorf("%d requests to the Slack receiver and %d to the other organisation's, want 0", slackRC.count(), otherRC.count())
			}
		})
	}
}

// TestEmailPartialFinalReplyResends (#574 review r1 #2): a final reply cut after 1, 2 or 4 bytes
// ("2", "25", "250 ") is an unknown outcome: retried (connection_reset), then delivered, with the
// same MIME bytes and so the same Message-ID.
func TestEmailPartialFinalReplyResends(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			type run struct {
				srv *notifytest.SMTPServer
				id  uuid.UUID
			}
			var runs []run
			for _, partial := range []string{"2", "25", "250 "} {
				srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{On: onAt(1, "DOT", notifytest.SMTPStep{Reply: partial, Cut: true})})
				id, _ := e.emailJob(t, e.org, emailHook(srv, "none", nil), 3, notifytest.Job{})
				runs = append(runs, run{srv, id})
			}
			e.start(t, wopts{})
			for i, r := range runs {
				waitFor(t, 60*time.Second, "the email job", e.done(t, r.id))
				if got := statusesOf(e.rows(t, r.id)); got != "retrying/connection_reset/NULL delivered/NULL/250" {
					t.Errorf("partial %d: rows %s", i, got)
				}
				d := r.srv.Data()
				if len(d) != 2 || !bytes.Equal(d[0], d[1]) || !bytes.Contains(d[0], []byte("\r\nMessage-ID: <")) {
					t.Errorf("partial %d: %d messages, want 2 byte-equal with one Message-ID", i, len(d))
				}
			}
		})
	}
}

// TestEmailPasswordRotationSnapshot (#574 review r2 #1): while the worker is between its read of
// the contact point and its read of the password, one save moves the integration to another relay
// and replaces the password (the secret row keeps its id). The worker reads both from one
// snapshot, and the render refuses a contact point other than the snapshot's (#628 §4.1), so the
// run reads them again: the new password goes to the new relay, and the previous relay never
// receives the new password.
func TestEmailPasswordRotationSnapshot(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			prev := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS})
			next := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS})
			const oldPW, newPW = "old-password-0123", "new-password-4567"
			hook := emailHook(prev, "tls", map[string]any{"auth": map[string]any{"username": "relay-user"}})
			hook.SMTPPassword = oldPW
			id, _ := e.emailJob(t, e.org, hook, 0, notifytest.Job{})
			cpID := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT contact_point_id::text FROM delivery_jobs WHERE id = $1", id))
			ref := storetest.QueryString(t, e.tdb.SuperURL, `SELECT integrations->0->'settings'->'auth'->'password'->>'ref' FROM contact_points WHERE id = $1`, cpID)
			var once sync.Once
			at := func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p != notify.HookLoadSecrets || info.Job != id {
					return true
				}
				once.Do(func() {
					// One save: the new relay and the new password, committed while the worker waits.
					moved := emailHook(next, "tls", map[string]any{"auth": map[string]any{"username": "relay-user"}}).Email
					moved["auth"].(map[string]any)["password"] = map[string]any{"ref": ref}
					integs, _ := json.Marshal([]map[string]any{{"uid": "hook", "kind": "email", "disabled": false, "settings": moved}})
					var in secrets.Input
					if err := json.Unmarshal([]byte(`{"value":"`+newPW+`"}`), &in); err != nil {
						t.Error(err)
						return
					}
					err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
						refs, err := e.sec.ApplyAll(ctx, tx, core.LocalActor(), secrets.OwnerRow{Table: "contact_points", ID: cpID},
							map[string]secrets.Input{"hook.auth.password": in})
						if err != nil {
							return err
						}
						if refs["hook.auth.password"].String() != ref {
							t.Errorf("the rotation moved the secret row: %v, want %s", refs, ref)
						}
						return tx.SetContactPointIntegrations(ctx, cpID, integs)
					})
					if err != nil {
						t.Errorf("the concurrent save: %v", err)
					}
				})
				return true
			}
			e.start(t, wopts{at: at})
			waitFor(t, 60*time.Second, "the email job", e.done(t, id))
			var got []string
			for _, s := range prev.Sessions() {
				for _, l := range s.Lines {
					if r, ok := strings.CutPrefix(l, "auth-response "); ok {
						dec, _ := base64.StdEncoding.DecodeString(r)
						got = append(got, string(dec))
					}
				}
			}
			for _, cred := range got {
				if strings.Contains(cred, newPW) {
					t.Fatalf("the previous relay received the new password")
				}
			}
			// The job had no body: the render checks the snapshot's contact point (#628 §4.1), so the
			// save makes the run take the snapshot again and send the new pair, whole.
			var gotNext []string
			for _, s := range next.Sessions() {
				for _, l := range s.Lines {
					if r, ok := strings.CutPrefix(l, "auth-response "); ok {
						dec, _ := base64.StdEncoding.DecodeString(r)
						gotNext = append(gotNext, string(dec))
					}
				}
			}
			if len(got) != 0 {
				t.Errorf("the previous relay got %d credential lines, want none (the run read the saved pair)", len(got))
			}
			if len(gotNext) != 1 || !strings.HasSuffix(gotNext[0], "\x00"+newPW) {
				t.Errorf("the new relay got %d credential lines, want the new password once", len(gotNext))
			}
			if j := e.job(t, id); j.status != "delivered" {
				t.Errorf("job %s %q, want delivered with the new pair", j.status, j.lastErr)
			}
		})
	}
}
