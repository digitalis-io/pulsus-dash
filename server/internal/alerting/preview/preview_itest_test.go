//go:build itest

package preview_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// each runs fn on every cluster, in parallel.
func each(t *testing.T, fn func(t *testing.T, c storetest.Cluster)) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			fn(t, c)
		})
	}
}

// mask saves a redaction policy masking every match of pattern.
func (e *env) mask(t *testing.T, pattern string) {
	t.Helper()
	doc, _ := json.Marshal(map[string]any{"schemaVersion": 1, "rules": []any{map[string]any{"name": "m", "match": "value", "pattern": pattern}}})
	if _, err := redact.NewService(e.db, nil).Save(itestCtx(t), e.rc, 0, doc); err != nil {
		t.Fatalf("redaction policy: %v", err)
	}
}

// unusable stores a redaction policy no loader can compile.
func (e *env) unusable(t *testing.T) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind)
		VALUES ($1, 1, 1, '{"schemaVersion":1,"extra":1}', now(), 'local')
		ON CONFLICT (org_id) DO UPDATE SET doc = EXCLUDED.doc, version = redaction_policies.version + 1`, uuid.UUID(e.org))
}

// slackText is a Slack body's text member (its title).
func slackText(t *testing.T, raw string) string {
	t.Helper()
	var b struct{ Text string }
	if err := json.Unmarshal([]byte(raw), &b); err != nil {
		t.Fatalf("slack body: %v", err)
	}
	return b.Text
}

// emailView is an email payload's view.
func emailView(t *testing.T, p *pvPayload) email.MessageView {
	t.Helper()
	var v struct {
		From, Subject, Text, HTML string
		To, Cc                    []string
	}
	if p == nil || json.Unmarshal(p.View, &v) != nil {
		t.Fatalf("email payload %+v", p)
	}
	return email.MessageView{From: v.From, To: v.To, Cc: v.Cc, Subject: v.Subject, Text: v.Text, HTML: v.HTML}
}

// instances are a webhook body's alerts' instance labels.
func instances(t *testing.T, raw string) []string {
	t.Helper()
	var b struct {
		Alerts []struct{ Labels map[string]string }
	}
	if err := json.Unmarshal([]byte(raw), &b); err != nil {
		t.Fatalf("webhook body: %v", err)
	}
	var out []string
	for _, a := range b.Alerts {
		out = append(out, a.Labels["instance"])
	}
	return out
}

// TestPreviewParityPastJob (itest:notification-preview-parity, ALR-064): the Slack job's
// integration renders exactly the stored body: sent, matching, its hash the stored body_hash.
func TestPreviewParityPastJob(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f := newF(t, e)
		job := f.job(t, "s1", "a")
		hash, body := e.storedHash(t, job)
		r := e.post(t, savedJob(f.R.UID, job)).ok(t)
		s1 := r.integration(t, "p", "s1")
		if !s1.Sent || s1.Stored == nil || !s1.Stored.Matches || s1.Stored.Sha256 != hash || s1.Payload == nil || sha([]byte(s1.Payload.Raw)) != hash ||
			s1.Status != "rendered" || s1.Stored.Size != int64(len(body)) {
			t.Fatalf("s1 %+v, want sent and matching %s", s1, hash)
		}
		if r.Source != "job" || len(r.Targets) != 1 || len(r.Targets[0].Integrations) != 4 {
			t.Errorf("answer %+v", r)
		}
		for _, uid := range []string{"w1", "e1", "p1"} {
			if i := r.integration(t, "p", uid); i.Sent || i.Stored != nil || i.Status != "rendered" {
				t.Errorf("%s %+v", uid, i)
			}
		}
	})
}

// TestPreviewPastJobRendersNow (ALR-064): a past job renders through the current templates: a
// library edit shows, and the stored hash no longer matches.
func TestPreviewPastJobRendersNow(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f := newF(t, e)
		job := f.job(t, "e1", "a")
		e.putTemplate(t, "footer", footer("— v2"))
		e1 := e.post(t, savedJob(f.R.UID, job)).ok(t).integration(t, "p", "e1")
		if v := emailView(t, e1.Payload); !strings.Contains(v.Text, "— v2") || e1.Stored == nil || e1.Stored.Matches || !e1.Sent {
			t.Fatalf("e1 %+v", e1)
		}
	})
}

// TestPreviewRedactsPastJob (ALR-067): the policy masks a label value of the stored payload in
// every rendered byte.
func TestPreviewRedactsPastJob(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f := newF(t, e)
		e.mask(t, `ops@example\.test`)
		n := firing(f.R, map[string]string{"team": "payments", "instance": "a", "owner": "ops@example.test"}, clock.Add(-time.Minute))
		job := e.freeze(t, f.P, "p", "w1", n)
		a := e.post(t, savedJob(f.R.UID, job))
		a.ok(t)
		if bytes.Contains(a.raw, []byte("ops@example.test")) || bytes.Contains(a.raw, []byte(`ops@example.test`)) {
			t.Fatal("the masked value is in the answer")
		}
		if w1 := a.body.integration(t, "p", "w1"); w1.Payload == nil || !strings.Contains(w1.Payload.Raw, "[redacted-") {
			t.Errorf("w1 %+v", w1)
		}
	})
}

// TestPreviewBacktestSlackEmail (ALR-013): a backtested firing routes through v1 to P: the Slack
// title and the email subject, the email to b@x.test.
func TestPreviewBacktestSlackEmail(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		e.contactPoint(t, "p", "", nil, e.slackI("s1"), emailI("e1"))
		e.route(t, 0, teamTree([3]string{"team", "payments", "p"}))
		r := e.rule(t, "checkout 5xx", "payments", "SEV2", nil, nil)
		got := e.post(t, savedBacktest(r.UID, map[string]string{"team": "payments", "instance": "a"})).ok(t)
		if got.PolicyVersion == nil || *got.PolicyVersion != 1 || got.Source != "backtest" || got.Status != "firing" || len(got.Targets) != 1 ||
			got.Targets[0].ContactPoint == nil || got.Targets[0].ContactPoint.UID != "p" {
			t.Fatalf("answer %+v", got)
		}
		const title = "● Firing (1): checkout 5xx · SEV2"
		if s := got.integration(t, "p", "s1"); s.Payload == nil || slackText(t, s.Payload.Raw) != title {
			t.Errorf("s1 %+v", s)
		}
		e1 := got.integration(t, "p", "e1")
		if v := emailView(t, e1.Payload); v.Subject != title || !slices.Equal(v.To, []string{"b@x.test"}) || v.From != "a@x.test" {
			t.Errorf("e1 view %+v", v)
		}
	})
}

// slackJobQ is F with Q holding s1 too, and P's Slack job.
func slackJobQ(t *testing.T, e *env) (fixture, uuid.UUID) {
	t.Helper()
	f := newF(t, e)
	e.contactPoint(t, "q", "", nil, e.slackI("s1"))
	return f, f.job(t, "s1", "a")
}

// TestPreviewJobContactPoint (r1 #1): a past job renders for its own contact point only: another
// one is preview.contactPoint.jobFixed.
func TestPreviewJobContactPoint(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f, job := slackJobQ(t, e)
		req := savedJob(f.R.UID, job)
		req["contactPoint"] = "q"
		if a := e.post(t, req); a.status != http.StatusBadRequest || a.field() != "/contactPoint preview.contactPoint.jobFixed" {
			t.Fatalf("%d %s", a.status, a.raw)
		}
	})
}

// TestPreviewSentWithinJobCP (r1 #1): without a contact point, only P, and sent on (P, s1) alone
// (Q's s1 has the same uid and is not the job's).
func TestPreviewSentWithinJobCP(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f, job := slackJobQ(t, e)
		r := e.post(t, savedJob(f.R.UID, job)).ok(t)
		if len(r.Targets) != 1 || r.Targets[0].ContactPoint.UID != "p" || !r.integration(t, "p", "s1").Sent {
			t.Fatalf("answer %+v", r)
		}
	})
}

// TestPreviewOneSnapshot (r1 #2): a policy and template change committed after the routing does
// not reach the preview: P, v1, "— v1".
func TestPreviewOneSnapshot(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		var once sync.Once
		var e *env
		hook := func() {
			once.Do(func() {
				e.route(t, 1, teamTree([3]string{"team", "payments", "q"}))
				e.setText(t, "p", "NEW")
			})
		}
		e = newEnv(t, c, envOpts{afterSimulate: hook})
		e.contactPoint(t, "q", "", nil, e.slackI("s1"))
		f := newF(t, e)
		r := e.post(t, savedBacktest(f.R.UID, map[string]string{"team": "payments", "instance": "a"})).ok(t)
		s1 := r.integration(t, "p", "s1")
		if *r.PolicyVersion != 1 || len(r.Targets) != 1 || s1.Payload == nil || !strings.Contains(s1.Payload.Raw, "— v1") ||
			strings.Contains(s1.Payload.Raw, "NEW") {
			t.Fatalf("answer %+v", r)
		}
		// The change is committed: the next preview sees it.
		if r := e.post(t, savedBacktest(f.R.UID, map[string]string{"team": "payments", "instance": "a"})).ok(t); *r.PolicyVersion != 2 ||
			r.Targets[0].ContactPoint.UID != "q" {
			t.Errorf("after the change %+v", r)
		}
	})
}

// TestPreviewDigestExactPrefix (r2 #1): a digest renders exactly the members its body carried
// (b–e), even when the members would now pack differently.
func TestPreviewDigestExactPrefix(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		d := newD(t, e, nil)
		e.putTemplate(t, "footer", footer("x"))
		w1 := e.post(t, savedJob(d.R.UID, d.job)).ok(t).integration(t, "p", "w1")
		if w1.Status != "rendered" || w1.Payload == nil || !slices.Equal(instances(t, w1.Payload.Raw), []string{"b", "c", "d", "e"}) ||
			w1.Members == nil || *w1.Members != 5 {
			t.Fatalf("w1 %+v", w1)
		}
	})
}

// TestPreviewDigestDuplicateAlert (r2 #1): when two prefixes carry the same alerts (the fifth
// member repeats the fourth's alert), the membership is not recoverable: as_sent, five members,
// no payload.
func TestPreviewDigestDuplicateAlert(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		d := newD(t, e, func(_ rule, ms []notify.Notification) { ms[4] = ms[3] })
		w1 := e.post(t, savedJob(d.R.UID, d.job)).ok(t).integration(t, "p", "w1")
		if w1.Status != "as_sent" || w1.Payload != nil || w1.Members == nil || *w1.Members != 5 || w1.Size != nil || w1.Stored == nil {
			t.Fatalf("w1 %+v", w1)
		}
	})
}

// TestPreviewDigestComposedLimit (r2 #4): a prefix that no longer composes within 256 KiB is
// failed digest_no_longer_fits, never fewer members.
func TestPreviewDigestComposedLimit(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		d := newD(t, e, nil)
		e.putTemplate(t, "footer", footer(strings.Repeat("x", 65536-len(footer("")))))
		w1 := e.post(t, savedJob(d.R.UID, d.job)).ok(t).integration(t, "p", "w1")
		if w1.Status != "failed" || w1.Reason == nil || *w1.Reason != "digest_no_longer_fits" || w1.Payload != nil {
			t.Fatalf("w1 %+v", w1)
		}
	})
}

// countingEngine is the template engine counting each render session's instance.
type countingEngine struct {
	*templates.Engine
	mu   sync.Mutex
	seen []string
}

func (c *countingEngine) Session(in model.RenderInput, p redact.Policy) (model.RenderSession, error) {
	c.mu.Lock()
	c.seen = append(c.seen, in.N.CommonLabels["instance"])
	c.mu.Unlock()
	return c.Engine.Session(in, p)
}

func (c *countingEngine) reset() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := c.seen
	c.seen = nil
	return out
}

// TestPreviewDigestRemainderNotRendered (r3 #3): the members after the prefix are never rendered:
// an override that fails only on f leaves no error, and no render saw f.
func TestPreviewDigestRemainderNotRendered(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		ce := &countingEngine{Engine: templates.New()}
		e := newEnv(t, c, envOpts{templates: ce})
		d := newD(t, e, nil)
		e.setText(t, "p", `{{template "footer" .}}{{if eq .CommonLabels.instance "f"}}{{index .Alerts 99}}{{end}}`)
		ce.reset()
		w1 := e.post(t, savedJob(d.R.UID, d.job)).ok(t).integration(t, "p", "w1")
		seen := ce.reset()
		if w1.Status != "rendered" || !slices.Equal(instances(t, w1.Payload.Raw), []string{"b", "c", "d", "e"}) || len(w1.Errors) != 0 {
			t.Fatalf("w1 %+v", w1)
		}
		if slices.Contains(seen, "f") || !slices.Contains(seen, "e") {
			t.Errorf("rendered instances %v", seen)
		}
	})
}

// TestPreviewDigestWithheld (r1 #3): a member of a rule the caller cannot read withholds the
// render: counted, no payload.
func TestPreviewDigestWithheld(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		var r2 rule
		d := newD(t, e, func(r rule, ms []notify.Notification) {
			r2 = e.rule(t, "other", "ops", "SEV3", nil, nil)
			ms[1] = firing(r2, map[string]string{"team": "payments", "instance": "c"}, clock.Add(-9*time.Minute))
		})
		e.az.only(d.R.ID)
		a := e.post(t, savedJob(d.R.UID, d.job))
		w1 := a.ok(t).integration(t, "p", "w1")
		if w1.Status != "withheld" || w1.Withheld != 1 || w1.Payload != nil || w1.Size != nil || w1.Sha256 != nil {
			t.Fatalf("w1 %+v", w1)
		}
		// Review r1 #1: no hash or comparison of the protected body either.
		hash, _ := e.storedHash(t, d.job)
		if w1.Stored != nil || bytes.Contains(a.raw, []byte(hash)) || bytes.Contains(a.raw, []byte(`"matches"`)) {
			t.Errorf("withheld entry carries stored metadata: %+v", w1.Stored)
		}
	})
}

// TestPreviewDigestRemainderRule (review r1 #2): a rule whose alert is only in a digest's unsent
// remainder did not send the job: the unknown job's 404.
func TestPreviewDigestRemainderRule(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		var r2 rule
		d := newD(t, e, func(r rule, ms []notify.Notification) {
			r2 = e.rule(t, "other", "payments", "SEV3", nil, nil)
			ms[4] = firing(r2, map[string]string{"team": "payments", "instance": "f"}, clock.Add(-6*time.Minute))
		})
		if a := e.post(t, savedJob(r2.UID, d.job)); a.status != http.StatusNotFound || a.field() != "/firing/job preview.firing.job.notFound" {
			t.Fatalf("%d %s", a.status, a.raw)
		}
		// The rule of the sent prefix still previews it.
		e.post(t, savedJob(d.R.UID, d.job)).ok(t)
	})
}

// TestPreviewAsSentNoBody (r2 #3): an as_sent digest answers metadata only: no masked value and
// no byte of the stored body.
func TestPreviewAsSentNoBody(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		d := newD(t, e, func(_ rule, ms []notify.Notification) { ms[4] = ms[3] })
		e.mask(t, `payments`)
		_, body := e.storedHash(t, d.job)
		a := e.post(t, savedJob(d.R.UID, d.job))
		w1 := a.ok(t).integration(t, "p", "w1")
		if w1.Status != "as_sent" || w1.Reason == nil || *w1.Reason != "split_digest_rerender_unavailable" {
			t.Fatalf("w1 %+v", w1)
		}
		if bytes.Contains(a.raw, []byte("payments")) || bytes.Contains(a.raw, body[:64]) {
			t.Error("the answer carries the stored body or a masked value")
		}
	})
}

// TestPreviewDigestShort (#806): a refused digest's short form renders as it was sent, every group of it. When only some
// of its alerts are recorded, as after newer news, the preview doesn't show those groups as the message: as_sent.
func TestPreviewDigestShort(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		d := newD(t, e, nil)
		short := uuid.New()
		e.waitDelivered(t, d.job)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET status = 'failed' WHERE id = $1", d.job) // refused: it told nothing
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, integration_kind,
			kind, due_at, max_attempts, timeout_ms, expires_at, fencing, payload) SELECT org_id, $2, sha256(id::text::bytea), contact_point_id, integration_uid,
			integration_idx, integration_kind, kind, now(), 1, 2000, now() + interval '1 hour', 1, jsonb_set(payload, '{digest,short}', '"receiver answered HTTP 413"')
			FROM delivery_jobs WHERE id = $1`, d.job, short)
		e.waitFrozen(t, short)
		e.waitDelivered(t, short)
		w1 := e.post(t, savedJob(d.R.UID, short)).ok(t).integration(t, "p", "w1")
		_, stored := e.storedHash(t, short)
		if w1.Payload == nil || w1.Payload.Raw != string(stored) || !strings.Contains(w1.Payload.Raw, "Digest: 5 notifications (short)") {
			t.Errorf("w1 %+v, want the short form as sent: %.300s", w1, stored)
		}
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM alert_notifications WHERE job_id = $1 AND starts_at > $2", short, d.members[2].Alerts[0].StartsAt)
		if w1 := e.post(t, savedJob(d.R.UID, short)).ok(t).integration(t, "p", "w1"); w1.Status != "as_sent" {
			t.Errorf("w1 %+v, want as_sent", w1)
		}
	})
}

// TestPreviewAsSentPolicyError (r2 #3): with an unusable policy an as_sent digest is 503.
func TestPreviewAsSentPolicyError(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		d := newD(t, e, func(_ rule, ms []notify.Notification) { ms[4] = ms[3] })
		e.unusable(t)
		a := e.post(t, savedJob(d.R.UID, d.job))
		if a.status != http.StatusServiceUnavailable || a.reason() != "redaction_policy_failed" || bytes.Contains(a.raw, []byte("payments")) {
			t.Fatalf("%d %s", a.status, a.raw)
		}
	})
}

// padRule is a rule routed to P whose annotations pad its bodies (padKey).
func padRule(t *testing.T, e *env, pad string) rule {
	t.Helper()
	return e.rule(t, "checkout 5xx", "payments", "SEV2", map[string]string{"team": "payments"}, map[string]string{padKey: pad})
}

// TestPreviewWebhookAtMaxBody (r1 #4): a body of exactly 4 MiB is rendered whole, its hash the
// stored body's.
func TestPreviewWebhookAtMaxBody(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		p := e.contactPoint(t, "p", "", nil, e.webhookI("w1"))
		r := padRule(t, e, "4194304:a")
		job := e.freeze(t, p, "p", "w1", firing(r, map[string]string{"team": "payments", "instance": "a"}, clock.Add(-time.Minute)))
		hash, body := e.storedHash(t, job)
		w1 := e.post(t, savedJob(r.UID, job)).ok(t).integration(t, "p", "w1")
		if len(body) != 4194304 || w1.Status != "rendered" || w1.Payload == nil || len(w1.Payload.Raw) != 4194304 || sha([]byte(w1.Payload.Raw)) != hash ||
			w1.Sha256 == nil || *w1.Sha256 != hash || !w1.Stored.Matches {
			t.Fatalf("stored %d bytes; w1 %s %v", len(body), w1.Status, w1.Size)
		}
	})
}

// TestPreviewEmailOverMaxBody (r1 #4): a body one byte over 4 MiB is too_large with its size and
// hash, no payload.
func TestPreviewEmailOverMaxBody(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		e.contactPoint(t, "p", "", nil, emailI("e1"))
		e.route(t, 0, teamTree([3]string{"team", "payments", "p"}))
		r := padRule(t, e, "4194305:a")
		e1 := e.post(t, savedBacktest(r.UID, map[string]string{"instance": "a"})).ok(t).integration(t, "p", "e1")
		if e1.Status != "too_large" || e1.Size == nil || *e1.Size != 4194305 || e1.Sha256 == nil || e1.Payload != nil {
			t.Fatalf("e1 %+v", e1)
		}
	})
}

// budgetSetup is P with w1–w3 and the text override calling footer, routed, and a rule whose
// bodies are 3.5 MiB of quotes (each ≈ 7 MiB in the answer).
func budgetSetup(t *testing.T, e *env) rule {
	t.Helper()
	e.putTemplate(t, "footer", footer("— v1"))
	e.contactPoint(t, "p", `{{template "footer" .}}`, nil, e.webhookI("w1"), e.webhookI("w2"), e.webhookI("w3"))
	e.route(t, 0, teamTree([3]string{"team", "payments", "p"}))
	return padRule(t, e, "3670016:\"")
}

// TestPreviewResponseBudget (r2 #8): the answer stays within 16 MiB: two bodies fit, the third is
// deferred.
func TestPreviewResponseBudget(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		r := budgetSetup(t, e)
		a := e.post(t, savedBacktest(r.UID, map[string]string{"instance": "a"}))
		got := a.ok(t)
		if len(a.raw) > 16<<20 {
			t.Errorf("answer %d bytes", len(a.raw))
		}
		for uid, want := range map[string]string{"w1": "rendered", "w2": "rendered", "w3": "deferred"} {
			if i := got.integration(t, "p", uid); i.Status != want || (want == "deferred") != (i.Payload == nil) {
				t.Errorf("%s %s, want %s", uid, i.Status, want)
			}
		}
	})
}

// TestPreviewEntryOverBudget (r2 #8): an entry too large for the answer even alone is too_large
// response_budget (4 MiB of a control byte encodes to 24 MiB).
func TestPreviewEntryOverBudget(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		e.contactPoint(t, "p", "", nil, emailI("e1"))
		e.route(t, 0, teamTree([3]string{"team", "payments", "p"}))
		req := map[string]any{"rule": map[string]any{"draft": json.RawMessage(draftJSON), "ownerTeam": "payments", "title": "checkout 5xx",
			"severity": "SEV2", "labels": map[string]string{"team": "payments"}, "annotations": map[string]string{padKey: "4194304:\x01"}},
			"firing": map[string]any{"backtest": map[string]any{"labels": map[string]string{"instance": "a"}, "startMs": clock.UnixMilli()}}}
		e1 := e.post(t, req).ok(t).integration(t, "p", "e1")
		if e1.Status != "too_large" || e1.Reason == nil || *e1.Reason != "response_budget" || e1.Payload != nil {
			t.Fatalf("e1 %+v", e1)
		}
	})
}

// withIntegration is req fetching the one integration (cp, uid).
func withIntegration(req map[string]any, cp, uid string) map[string]any {
	out := map[string]any{}
	for k, v := range req {
		out[k] = v
	}
	out["integration"] = map[string]any{"contactPoint": cp, "uid": uid}
	return out
}

// TestPreviewDeferredFresh (r2 #2): a deferred entry's fetch is a new preview: the template edit
// since shows, at its own renderedAt.
func TestPreviewDeferredFresh(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		r := budgetSetup(t, e)
		req := savedBacktest(r.UID, map[string]string{"instance": "a"})
		first := e.post(t, req).ok(t)
		if first.integration(t, "p", "w3").Status != "deferred" {
			t.Fatal("w3 is not deferred")
		}
		e.putTemplate(t, "footer", footer("— v2"))
		e.advance(65 * time.Second)
		got := e.post(t, withIntegration(req, "p", "w3")).ok(t)
		w3 := got.integration(t, "p", "w3")
		if w3.Status != "rendered" || !strings.Contains(w3.Payload.Raw, "— v2") || got.RenderedAt <= first.RenderedAt ||
			len(got.Targets) != 1 || len(got.Targets[0].Integrations) != 1 {
			t.Fatalf("fetch %+v (renderedAt %d, first %d)", w3.Status, got.RenderedAt, first.RenderedAt)
		}
	})
}

// TestPreviewDeferredNotEligible (r2 #2): a pair outside this preview's targets is refused.
func TestPreviewDeferredNotEligible(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f := newF(t, e)
		e.contactPoint(t, "q", "", nil, e.slackI("s1"))
		a := e.post(t, withIntegration(savedBacktest(f.R.UID, map[string]string{"instance": "a"}), "q", "s1"))
		if a.status != http.StatusBadRequest || a.field() != "/integration preview.integration.notEligible" {
			t.Fatalf("%d %s", a.status, a.raw)
		}
	})
}

// pqSetup routes team=payments to P and Q, each with s1 and its own text.
func pqSetup(t *testing.T, e *env) rule {
	t.Helper()
	e.contactPoint(t, "p", "P!", nil, e.slackI("s1"))
	e.contactPoint(t, "q", "Q!", nil, e.slackI("s1"))
	e.route(t, 0, teamTree([3]string{"team", "payments", "p"}, [3]string{"team", "payments", "q"}))
	return e.rule(t, "checkout 5xx", "payments", "SEV2", map[string]string{"team": "payments"}, nil)
}

// TestPreviewDeferredPairs (r3 #1): integrations are keyed by (contact point, uid): each fetch
// answers its own contact point's payload.
func TestPreviewDeferredPairs(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		r := pqSetup(t, e)
		req := savedBacktest(r.UID, map[string]string{"instance": "a"})
		for cp, want := range map[string]string{"p": "P!", "q": "Q!"} {
			got := e.post(t, withIntegration(req, cp, "s1")).ok(t)
			s1 := got.integration(t, cp, "s1")
			other := map[string]string{"p": "Q!", "q": "P!"}[cp]
			if len(got.Targets) != 1 || s1.Payload == nil || !strings.Contains(s1.Payload.Raw, want) || strings.Contains(s1.Payload.Raw, other) {
				t.Errorf("%s: %+v", cp, got)
			}
		}
	})
}

// TestPreviewDeferredLaterRoute (review r1 #5): a deferred fetch of a later routed target answers
// that target's own route id and path.
func TestPreviewDeferredLaterRoute(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		r := pqSetup(t, e)
		req := savedBacktest(r.UID, map[string]string{"instance": "a"})
		all := e.post(t, req).ok(t)
		var want pvTarget
		for _, tg := range all.Targets {
			if tg.ContactPoint != nil && tg.ContactPoint.UID == "q" {
				want = tg
			}
		}
		if want.RouteID == nil || all.Targets[0].ContactPoint.UID == "q" {
			t.Fatalf("q is not a later target: %+v", all.Targets)
		}
		got := e.post(t, withIntegration(req, "q", "s1")).ok(t)
		if len(got.Targets) != 1 || got.Targets[0].RouteID == nil || *got.Targets[0].RouteID != *want.RouteID ||
			!slices.Equal(got.Targets[0].RoutePath, want.RoutePath) {
			t.Fatalf("fetch route %v %v, want %v %v", got.Targets[0].RouteID, got.Targets[0].RoutePath, *want.RouteID, want.RoutePath)
		}
	})
}

// TestPreviewDeferredRouteChanged (r3 #4): a pair the first answer listed is refused once the
// routing no longer reaches it.
func TestPreviewDeferredRouteChanged(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		r := pqSetup(t, e)
		req := savedBacktest(r.UID, map[string]string{"instance": "a"})
		e.post(t, req).ok(t).integration(t, "q", "s1")
		e.route(t, 1, teamTree([3]string{"team", "payments", "p"}))
		if a := e.post(t, withIntegration(req, "q", "s1")); a.status != http.StatusBadRequest || a.field() != "/integration preview.integration.notEligible" {
			t.Fatalf("%d %s", a.status, a.raw)
		}
	})
}

// draftJSON is a draft ParsePreview accepts.
const draftJSON = `{"kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],"condition":{"ref":"A"},"interval":"1m"}`

// draftReq is a new draft's backtest request.
func draftReq(team string, labels map[string]string, series map[string]string) map[string]any {
	return map[string]any{"rule": map[string]any{"draft": json.RawMessage(draftJSON), "ownerTeam": team, "title": "checkout 5xx", "severity": "SEV2",
		"labels": labels}, "firing": map[string]any{"backtest": map[string]any{"labels": series, "startMs": clock.Add(-time.Minute).UnixMilli()}}}
}

// TestPreviewDeferredRevoked (r2 #2): a fetch checks the draft's write permission again.
func TestPreviewDeferredRevoked(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		newF(t, e)
		req := draftReq("payments-sre", map[string]string{"team": "payments"}, map[string]string{"instance": "a"})
		e.post(t, req).ok(t)
		e.az.deny("payments-sre")
		a := e.post(t, withIntegration(req, "p", "s1"))
		access, _ := a.err.Error.Hint["request_access"].(map[string]any)
		if a.status != http.StatusForbidden || access["owner_team"] != "payments-sre" {
			t.Fatalf("%d %s", a.status, a.raw)
		}
	})
}

// TestPreviewDraftUsesMeta (r5): a new draft renders and routes with its own title, severity and
// labels, never ParsePreview's placeholders.
func TestPreviewDraftUsesMeta(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		newF(t, e)
		a := e.post(t, draftReq("payments", map[string]string{"team": "payments"}, map[string]string{"instance": "a"}))
		got := a.ok(t)
		s1 := got.integration(t, "p", "s1")
		if got.Identity != "draft" || s1.Payload == nil || slackText(t, s1.Payload.Raw) != "● Firing (1): checkout 5xx · SEV2" {
			t.Fatalf("answer %+v", got)
		}
		for _, p := range []string{"SEV4", `"preview`, "preview\\"} {
			if strings.Contains(s1.Payload.Raw, p) {
				t.Errorf("the placeholder %q renders", p)
			}
		}
	})
}

// TestPreviewEmailRawAndView (r1 #4): an email payload's raw is the exact body (its hash the
// entry's) and its view reads back from it.
func TestPreviewEmailRawAndView(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f := newF(t, e)
		e1 := e.post(t, savedBacktest(f.R.UID, map[string]string{"instance": "a"})).ok(t).integration(t, "p", "e1")
		if e1.Payload == nil || e1.Sha256 == nil || sha([]byte(e1.Payload.Raw)) != *e1.Sha256 || *e1.Size != len(e1.Payload.Raw) {
			t.Fatalf("e1 %+v", e1)
		}
		want, err := email.View([]byte(e1.Payload.Raw))
		if err != nil {
			t.Fatal(err)
		}
		got := emailView(t, e1.Payload)
		if got.Subject != want.Subject || got.Text != want.Text || got.HTML != want.HTML || !slices.Equal(got.To, want.To) || !strings.Contains(got.Text, "— v1") {
			t.Errorf("view %+v, want %+v", got, want)
		}
	})
}

// TestPreviewDiagnosticsNoSource (r1 #5): an override that fails at run time is listed with its
// code, position and fixed message; no byte of its source is returned.
func TestPreviewDiagnosticsNoSource(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f := newF(t, e)
		e.setText(t, "p", `{{index .Alerts 99}}SECRET-7f3a`)
		e.mask(t, `SECRET-7f3a`)
		a := e.post(t, savedBacktest(f.R.UID, map[string]string{"instance": "a"}))
		w1 := a.ok(t).integration(t, "p", "w1")
		if len(w1.Errors) != 1 || w1.Errors[0].Template != "text" || w1.Errors[0].Code != "exec" || w1.Errors[0].Line == nil || *w1.Errors[0].Line != 1 ||
			w1.Errors[0].Message == nil || *w1.Errors[0].Message != "template execution failed" || w1.Fallback == nil || *w1.Fallback != "exec" {
			t.Fatalf("w1 errors %+v fallback %v", w1.Errors, w1.Fallback)
		}
		if bytes.Contains(a.raw, []byte("SECRET-7f3a")) || bytes.Contains(a.raw, []byte("index .Alerts")) {
			t.Error("the template source is in the answer")
		}
	})
}

// failOn is a policy that fails on one value and changes nothing else.
type failOn struct{ value string }

func (f failOn) Apply(_, v string) (string, error) {
	if v == f.value {
		return "", redact.ErrPolicy
	}
	return v, nil
}

// failOnLoader answers failOn for every organisation.
type failOnLoader struct{ failOn }

func (l failOnLoader) PolicyFor(context.Context, core.OrgID, redact.Source) (redact.Policy, error) {
	return l.failOn, nil
}

// TestPreviewDiagnosticsPolicyError (r1 #5): when the policy fails on an error's message, the
// error keeps its template and code only.
func TestPreviewDiagnosticsPolicyError(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{loader: failOnLoader{failOn{"template execution failed"}}})
		f := newF(t, e)
		e.setText(t, "p", `{{index .Alerts 99}}`)
		w1 := e.post(t, savedBacktest(f.R.UID, map[string]string{"instance": "a"})).ok(t).integration(t, "p", "w1")
		if len(w1.Errors) != 1 || w1.Errors[0].Template != "text" || w1.Errors[0].Code != "exec" || w1.Errors[0].Message != nil ||
			w1.Errors[0].Line != nil || w1.Errors[0].Col != nil {
			t.Fatalf("w1 errors %+v", w1.Errors)
		}
	})
}

// TestPreviewWritesNothing (scope): a preview in an organisation without a group key renders the
// placeholder id and writes no row.
func TestPreviewWritesNothing(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f := newF(t, e)
		count := func() string {
			return strings.Join(storetest.QueryRows(t, e.tdb.SuperURL, `SELECT (SELECT count(*) FROM secrets)::text || '/' ||
				(SELECT count(*) FROM delivery_jobs)::text || '/' || (SELECT count(*) FROM notification_deliveries)::text || '/' ||
				(SELECT count(*) FROM audit_events)::text || '/' || (SELECT count(*) FROM data_keys)::text`)[0], "")
		}
		before := count()
		got := e.post(t, savedBacktest(f.R.UID, map[string]string{"instance": "a"})).ok(t)
		if !got.GroupIDPlaceholder || got.integration(t, "p", "p1").Status != "rendered" {
			t.Fatalf("answer %+v", got)
		}
		if after := count(); after != before {
			t.Errorf("rows %s, before %s", after, before)
		}
	})
}

// TestPreviewJobOtherRule (tenancy): another rule's job is the unknown job's 404.
func TestPreviewJobOtherRule(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f := newF(t, e)
		r2 := e.rule(t, "other", "payments", "SEV3", nil, nil)
		job := e.freeze(t, f.P, "p", "w1", firing(r2, map[string]string{"instance": "a"}, clock.Add(-time.Minute)))
		if a := e.post(t, savedJob(f.R.UID, job)); a.status != http.StatusNotFound || a.field() != "/firing/job preview.firing.job.notFound" {
			t.Fatalf("%d %s", a.status, a.raw)
		}
	})
}

// TestPreviewJobOtherOrg (tenancy): organisation B cannot preview A's job.
func TestPreviewJobOtherOrg(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f := newF(t, e)
		job := f.job(t, "w1", "a")
		orgB, _ := core.NewOrgID()
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-b', 'Org B')", uuid.UUID(orgB))
		rcB := &core.RequestCtx{Org: orgB, Actor: core.LocalActor(), RequestID: "itest", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
		rb, err := e.rules.CreateRule(itestCtx(t), rcB, ruleSpec("checkout 5xx", "payments", "SEV2", nil, nil))
		if err != nil {
			t.Fatal(err)
		}
		loader, _ := redact.NewLoader(redact.LoaderOptions{})
		svc := e.previewsFor(t, loader)
		srvB := httptest.NewServer(gateway.New(gateway.Deps{Logger: e.logger, AlertRules: e.rules, AlertPreviews: svc, Authz: e.az, Org: orgB}))
		t.Cleanup(srvB.Close)
		b, _ := json.Marshal(savedJob(rb.UID, job))
		res, err := srvB.Client().Post(srvB.URL+"/api/dash/v1/alerting/preview", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		var body pvErrorBody
		_ = json.NewDecoder(res.Body).Decode(&body)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusNotFound || len(body.Error.Fields) != 1 || body.Error.Fields[0].Pointer != "/firing/job" {
			t.Fatalf("%d %+v", res.StatusCode, body)
		}
	})
}

// TestPreviewJobExpired (scope): a pruned job whose log row is kept is 404 notification_expired.
func TestPreviewJobExpired(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f := newF(t, e)
		job := f.job(t, "w1", "a")
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM delivery_jobs WHERE id = $1", job)
		if a := e.post(t, savedJob(f.R.UID, job)); a.status != http.StatusNotFound || a.reason() != "notification_expired" {
			t.Fatalf("%d %s", a.status, a.raw)
		}
	})
}

// TestPreviewDisabledIntegration (ALR-013): a disabled integration is listed, not rendered.
func TestPreviewDisabledIntegration(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f := newF(t, e)
		e.setDisabled(t, "p", "w1")
		if w1 := e.post(t, savedBacktest(f.R.UID, map[string]string{"instance": "a"})).ok(t).integration(t, "p", "w1"); w1.Status != "disabled" ||
			w1.Payload != nil {
			t.Fatalf("w1 %+v", w1)
		}
	})
}

// TestPreviewPolicyUnusable (T16-019): an unusable policy is 503 redaction_policy_failed.
func TestPreviewPolicyUnusable(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		f := newF(t, e)
		e.unusable(t)
		if a := e.post(t, savedBacktest(f.R.UID, map[string]string{"instance": "a"})); a.status != http.StatusServiceUnavailable ||
			a.reason() != "redaction_policy_failed" {
			t.Fatalf("%d %s", a.status, a.raw)
		}
	})
}

// both is one notification of the firing alerts of ns, a group by team.
func both(ns ...notify.Notification) notify.Notification {
	n := ns[0]
	n.Alerts, n.GroupLabels = nil, map[string]string{"team": "payments"}
	n.CommonLabels = map[string]string{"team": "payments", "severity": "SEV2"}
	n.PauseCheckRules = &[]uuid.UUID{}
	for _, x := range ns {
		n.Alerts = append(n.Alerts, x.Alerts...)
	}
	return n
}

// delivered freezes n on P's integration uid and waits until it is delivered.
func (e *env) delivered(t *testing.T, cp uuid.UUID, uid string, n notify.Notification) uuid.UUID {
	t.Helper()
	id := e.freeze(t, cp, "p", uid, n)
	e.waitDelivered(t, id)
	return id
}

func (e *env) waitDelivered(t *testing.T, id uuid.UUID) {
	t.Helper()
	end := time.Now().Add(time.Minute)
	for {
		s := storetest.QueryString(t, e.tdb.SuperURL, "SELECT outcome FROM notification_job_log WHERE job_id = $1", id)
		if s == "delivered" {
			return
		}
		if time.Now().After(end) {
			t.Fatalf("job %s is %s, want delivered", id, s)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// TestPreviewSentNew (#783 §3): the marks of a sent message are stored with its job, so its preview is
// the message that was sent, now and after a later message was delivered, when no alert is new any more:
// (a) Slack and (c) a webhook with maxAlerts 1, each with a known and a new alert, (b) a webhook's first
// message, (d) a digest whose payload came with an older job's marks.
func TestPreviewSentNew(t *testing.T) {
	each(t, func(t *testing.T, c storetest.Cluster) {
		e := newEnv(t, c, envOpts{})
		w2 := e.webhookI("w2")
		w2["settings"].(map[string]any)["maxAlerts"] = 1
		p := e.contactPoint(t, "p", "", nil, e.webhookI("w1"), e.slackI("s1"), w2, e.webhookI("w3"))
		ra, rb := e.rule(t, "Disk full", "payments", "SEV2", nil, nil), e.rule(t, "API errors", "payments", "SEV2", nil, nil)
		series := map[string]string{"team": "payments"}
		a, b := firing(ra, series, clock.Add(-5*time.Minute)), firing(rb, series, clock.Add(-4*time.Minute))
		type sent struct {
			name, uid string
			job       uuid.UUID
			title     string
			alerts    []string // name, or name+ when marked new
		}
		var jobs []sent
		add := func(name, uid string, job uuid.UUID, title string, alerts ...string) {
			jobs = append(jobs, sent{name, uid, job, title, alerts})
		}
		e.delivered(t, p, "s1", both(a))
		add("(a) slack", "s1", e.delivered(t, p, "s1", both(a, b)), "● Firing (2): API errors (new) + 1 more · SEV2")
		add("(b) webhook, first", "w1", e.delivered(t, p, "w1", both(a, b)), "● Firing (2): Disk full + 1 more · SEV2", "Disk full+", "API errors+")
		e.delivered(t, p, "w2", both(a))
		// maxAlerts keeps only the new alert, and a title is over the alerts kept: nothing to mark it off.
		add("(c) webhook, maxAlerts 1", "w2", e.delivered(t, p, "w2", both(a, b)), "● Firing (1): API errors · SEV2", "API errors+")
		e.delivered(t, p, "w3", both(a))
		stale := both(a, b)
		stale.Alerts = slices.Clone(stale.Alerts)
		stale.Alerts[0].New = true
		dj := e.digestJob(t, p, "w3", []notify.Notification{stale})
		e.waitDelivered(t, dj)
		add("(d) digest", "w3", dj, "Digest: 1 notification", "Disk full", "API errors+")
		check := func(when string) {
			for _, j := range jobs {
				i := e.post(t, savedJob(ra.UID, j.job)).ok(t).integration(t, "p", j.uid)
				_, stored := e.storedHash(t, j.job)
				if i.Stored == nil || !i.Stored.Matches || i.Payload == nil || i.Payload.Raw != string(stored) {
					t.Errorf("%s, %s: the preview is not the message sent (%s)", j.name, when, stored)
					continue
				}
				if j.uid == "s1" {
					if got := slackText(t, i.Payload.Raw); got != j.title {
						t.Errorf("%s, %s: title %q, want %q", j.name, when, got, j.title)
					}
					continue
				}
				var body struct {
					Title, Message string
					Alerts         []struct {
						Labels map[string]string
						New    bool
					}
				}
				if err := json.Unmarshal([]byte(i.Payload.Raw), &body); err != nil {
					t.Fatal(err)
				}
				var got []string
				for _, al := range body.Alerts {
					n := al.Labels["alertname"]
					if al.New {
						n += "+"
					}
					got = append(got, n)
				}
				if body.Title != j.title || !slices.Equal(got, j.alerts) {
					t.Errorf("%s, %s: %q with %q, want %q with %q", j.name, when, body.Title, got, j.title, j.alerts)
				}
				if j.job == dj && !strings.Contains(body.Message, "[1/1] ● Firing (2): API errors (new) + 1 more · SEV2") {
					t.Errorf("%s, %s: message %q", j.name, when, body.Message)
				}
			}
		}
		check("at once")
		for _, uid := range []string{"s1", "w1", "w2", "w3"} {
			e.delivered(t, p, uid, both(a, b))
		}
		check("after a repeat")
	})
}
