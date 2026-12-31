//go:build itest

package dispatch

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:silence-kinds (ADR-0098): what each kind of contact point hears at the end of a silence, of an alert that it was told of before and that
// still fires: open there, closed there by a person, deleted there; and that a repeat after it says no more than any repeat.

// kindsEnv is an environment whose default contact point has an integration of every kind.
type kindsEnv struct {
	*silEnv
	smtp *notifytest.SMTPServer
	io   *notifytest.IncidentSource
	site *notifytest.JiraSite
}

// kindsTiming repeats after two intervals.
var kindsTiming = Timing{GroupWait: time.Second, GroupInterval: time.Minute, RepeatInterval: 5 * time.Minute}

func newKindsEnv(t *testing.T, c storetest.Cluster, interim bool, mod ...func(*envOptions)) *kindsEnv {
	t.Helper()
	k := &kindsEnv{silEnv: &silEnv{podEnv: &podEnv{henv: newEnv(t, c, mod...)}, routed: !interim, timing: kindsTiming},
		smtp: notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain}),
		io:   notifytest.IncidentSources().NewSource(t, nil), site: notifytest.JiraSites().NewSite(t, notifytest.SiteOptions{})}
	k.pd = notifytest.PagerDutyEvents().NewRoute(t, nil)
	val := func(v string) map[string]string { return map[string]string{"value": v} }
	hook := func(kind string) map[string]any {
		return map[string]any{"uid": kind, "kind": kind, "settings": map[string]any{"url": val(k.rc.URL + "/" + kind)}}
	}
	sub, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	k.pdCreate(t, k.pdContacts(), "oncall", true, nil, hook("webhook"), hook("slack"), hook("teams"),
		map[string]any{"uid": "email", "kind": "email", "settings": map[string]any{"host": "127.0.0.1", "port": int(k.smtp.Port), "security": "none",
			"from": "alerts@example.test", "to": []any{"ops@example.test"}}},
		map[string]any{"uid": "push", "kind": "push", "settings": map[string]any{"urgency": "auto", "subscription": map[string]any{"endpoint": val(k.rc.URL + "/push"),
			"keys": map[string]any{"p256dh": val(base64.RawURLEncoding.EncodeToString(sub.PublicKey().Bytes())), "auth": val(base64.RawURLEncoding.EncodeToString(make([]byte, 16)))}}}},
		pdInteg("pd", k.pd.Key), ioInteg("io", k.io), jiraInteg("jira", k.site))
	k.node, k.pod = k.ruleT(t, k.org, "node-down", "NodeDown"), k.ruleT(t, k.org, "pod-not-ready", "PodNotReady")
	k.takeOver(t)
	k.t0 = k.clock.Now()
	if k.routed {
		k.route(t, k.d, k.w, k.org, silTree(kindsTiming, "", ""))
	}
	return k
}

// messages are the numbers of messages by kind; those of a ticket as "tickets/comments".
func (k *kindsEnv) messages(t *testing.T) map[string]string {
	t.Helper()
	k.settle(t)
	out := map[string]int{}
	for _, p := range k.rc.Posts() {
		out[strings.TrimPrefix(p.Path, "/")]++
	}
	got := map[string]string{"email": fmt.Sprint(len(k.smtp.Data())), "pagerduty": fmt.Sprint(len(k.pd.Events())), "incidentio": fmt.Sprint(len(k.io.Events()))}
	for _, kind := range []string{"webhook", "slack", "teams", "push"} {
		got[kind] = fmt.Sprint(out[kind])
	}
	is, comments := k.site.Issues(), 0
	for _, i := range is {
		comments += len(i.Comments)
	}
	got["jira"] = fmt.Sprintf("%d/%d", len(is), comments)
	return got
}

// want checks that every kind but Jira has n messages, and Jira so many tickets and comments.
func (k *kindsEnv) want(t *testing.T, when string, n int, jira string) {
	t.Helper()
	for kind, got := range k.messages(t) {
		want := fmt.Sprint(n)
		if kind == "jira" {
			want = jira
		}
		if got != want {
			t.Errorf("%s: %s has %s messages, want %s", when, kind, got, want)
		}
	}
	if t.Failed() {
		t.Fatalf("jobs: %s\nJira: %s", k.jiraJobs(), k.site.Calls())
	}
}

func (k *kindsEnv) lastComment() string {
	is := k.site.Issues()
	if cs := is[len(is)-1].Comments; len(cs) > 0 {
		return cs[len(cs)-1]
	}
	return ""
}

const stillFiring = "Still firing after a silence. 1 firing now in this group."

// TestSilenceKinds goes through four silences of one alert: its incidents are open, then closed by a person, then its ticket is deleted; in the last
// it ends.
func TestSilenceKinds(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		k := newKindsEnv(t, c, interim)
		k.podIs(t, 1, "n1", "firing", 0)
		k.pass(t, 0, 1)
		k.want(t, "told", 1, "1/0")

		k.silence(t, "s1", podsScope, 10, 130)
		k.pass(t, 61, 121)
		k.want(t, "in the silence", 1, "1/0")
		k.pass(t, 132, 133)
		k.want(t, "open there", 2, "1/1")
		if got := k.lastComment(); !strings.HasPrefix(got, stillFiring) {
			t.Errorf("the comment says %q, want %q", got, stillFiring)
		}
		pd, io := k.pd.Incidents(), k.io.Alerts()
		if len(pd) != 1 || pd[0].Resolved || pd[0].Triggers != 2 || len(io) != 1 || io[0].Resolved {
			t.Errorf("PagerDuty %+v, incident.io %+v: want the one incident, updated, and the one alert", pd, io)
		}
		for s := 181; s <= 481; s += 60 {
			k.pass(t, s)
		}
		k.want(t, "the repeat", 3, "1/1")

		k.pd.ResolveByHand()
		k.io.ResolveByHand()
		k.site.Edit(0, func(i *notifytest.JiraIssue) { i.Status = "Done" })
		k.silence(t, "s2", podsScope, 490, 610)
		k.pass(t, 541, 601)
		k.want(t, "closed there, in the silence", 3, "1/1")
		k.pass(t, 612, 613)
		k.want(t, "closed there", 4, "2/1")
		pd, io = k.pd.Incidents(), k.io.Alerts()
		if len(pd) != 2 || pd[1].Resolved || pd[0].Dedup != pd[1].Dedup || len(io) != 2 || io[1].Resolved || io[0].Dedup != io[1].Dedup {
			t.Errorf("PagerDuty %+v, incident.io %+v: want a second one under the same key", pd, io)
		}
		if is := k.site.Issues(); is[0].Labels[0] != is[1].Labels[0] || is[1].Done() {
			t.Errorf("tickets %+v, want an open second one of the group", is)
		}

		k.site.Edit(1, func(i *notifytest.JiraIssue) { i.Deleted = true })
		k.silence(t, "s3", podsScope, 620, 730)
		k.pass(t, 661, 721)
		// It turns NoData meanwhile: that copy starts with the mark and knows nothing of the silences before.
		k.podIs(t, 1, "n1", "nodata", 722)
		k.pass(t, 723, 732, 733)
		k.want(t, "deleted there, and it turned NoData", 5, "3/1")
		for s := 781; s <= 1081; s += 60 {
			k.pass(t, s)
		}
		k.want(t, "the second repeat", 6, "3/1")

		k.silence(t, "s4", podsScope, 1090, 2000)
		k.pass(t, 1141)
		k.podIs(t, 1, "n1", "resolved", 1150)
		k.pass(t, 1201)
		k.want(t, "over in the silence", 7, "3/2")
		if got := k.lastComment(); !strings.HasPrefix(got, "All alerts of this group have ended.") {
			t.Errorf("the last comment says %q", got)
		}
		k.idle(t)
	})
}

// TestSilenceKindsReplaced: the message at the end of the silence is replaced by a newer one of the group before it was sent. The newer one
// makes the comment, and only it, whether it tells an end or another state of the alert.
func TestSilenceKindsReplaced(t *testing.T) {
	for _, state := range []string{"firing", "nodata"} {
		t.Run(state, func(t *testing.T) {
			bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
				k := newKindsEnv(t, c, interim, func(o *envOptions) { o.noWorker = true })
				_, stop := k.startWorker(t, nil)
				k.podIs(t, 1, "n1", "firing", 0)
				k.podIs(t, 2, "n2", "firing", 0)
				k.pass(t, 0, 1)
				waitIssues(t, k.site, "the ticket", issuesAre(1, 0))
				k.settle(t)
				stop()
				k.silence(t, "s", podScope(1), 10, 130)
				k.pass(t, 61, 121, 132)
				if state == "firing" {
					k.podIs(t, 2, "n2", "resolved", 140)
				} else {
					k.podIs(t, 1, "n1", state, 140)
				}
				k.pass(t, 141, 181)
				if n := k.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND integration_kind = 'jira' AND done_at IS NULL", uuid.UUID(k.org)); n != 2 {
					t.Fatalf("%d messages wait for Jira, want 2", n)
				}
				k.startWorker(t, nil)
				k.settle(t)
				is := k.site.Issues()
				if len(is) != 1 || len(is[0].Comments) != 1 || !strings.HasPrefix(is[0].Comments[0], "Still firing after a silence.") {
					t.Errorf("tickets %+v, want one comment that the alert still fires\n%s", is, k.jiraJobs())
				}
				for s := 241; s <= 541; s += 60 {
					k.pass(t, s)
				}
				k.settle(t)
				if is := k.site.Issues(); len(is) != 1 || len(is[0].Comments) != 1 || k.site.Count(http.MethodPost, "/issue") != 1 {
					t.Errorf("after a repeat: %+v", is)
				}
			})
		})
	}
}

// TestSilenceKindsJoined: an alert that began in the silence and joins an open ticket at its end is told there, once.
func TestSilenceKindsJoined(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		k := newKindsEnv(t, c, interim)
		k.podIs(t, 1, "n1", "firing", 0)
		k.pass(t, 0, 1)
		k.silence(t, "s", podScope(2), 10, 130)
		k.podIs(t, 2, "n2", "firing", 20)
		k.pass(t, 20, 61, 121)
		k.want(t, "in the silence", 1, "1/0")
		k.pass(t, 132, 133)
		k.want(t, "after it", 2, "1/1")
		k.pass(t, 181, 241, 301, 361, 421, 481)
		k.want(t, "the repeat", 3, "1/1")
	})
}

// TestSilenceKindsDigest: a mail contact point with a digest mode gets the alert at the end of the silence as a member of its digest.
func TestSilenceKindsDigest(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		e := newEnv(t, c)
		srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
		e.digestMail(t, srv, 60)
		e.activate(t)
		pod := e.ruleT(t, e.org, "pod-not-ready", "PodNotReady")
		x := &silEnv{podEnv: &podEnv{henv: e, pod: pod, t0: e.clock.Now()}, routed: !interim, timing: silTiming}
		x.takeOver(t)
		if !interim {
			x.route(t, x.d, x.w, x.org, strings.Replace(silTree(silTiming, "", ""), "oncall", "mail", 1))
		}
		e.emitL(t, e.org, pod, 1, "firing", x.at(0), map[string]string{"severity": "SEV4", "series": "A", "app": "shop"})
		x.pass(t, 0, 1)
		x.silence(t, "s", podsScope, 10, 130)
		x.pass(t, 61, 62, 121, 132)
		if got := e.digested(t, pod); got != "A" {
			t.Errorf("before the digest is due the digests tell the pod %q, want A once", got)
		}
		x.pass(t, 193)
		x.settle(t)
		if got := e.digested(t, pod); got != "A | A" || len(srv.Data()) != 2 {
			t.Errorf("the digests tell the pod %q in %d mails, want A again, in a second (%s)", got, len(srv.Data()),
				e.q("SELECT string_agg(status || ' ' || coalesce(last_error, ''), ', ') FROM delivery_jobs"))
		}
	})
}
