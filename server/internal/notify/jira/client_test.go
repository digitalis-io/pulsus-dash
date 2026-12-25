package jira

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// answer is one scripted answer; status 0 closes the connection.
type answer struct {
	status int
	body   string
	header map[string]string
}

// site answers each request by its method and URL ("GET /rest/api/2/myself"), and records it.
type site struct {
	*httptest.Server
	mu      sync.Mutex
	answers map[string]answer
	calls   []string
	bodies  map[string]string
	headers []http.Header
}

func newSite(t *testing.T) *site {
	t.Helper()
	s := &site{}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		k := r.Method + " " + r.URL.RequestURI()
		s.mu.Lock()
		defer s.mu.Unlock()
		s.calls, s.headers = append(s.calls, k), append(s.headers, r.Header.Clone())
		s.bodies[k] = string(b)
		a, ok := s.answers[k]
		if !ok {
			t.Errorf("a request that was not expected: %s %s", k, b)
			a.status = http.StatusTeapot
		}
		if a.status == 0 {
			panic(http.ErrAbortHandler)
		}
		for k, v := range a.header {
			w.Header().Set(k, v)
		}
		w.Header().Set("Content-Type", "application/json;charset=UTF-8")
		w.WriteHeader(a.status)
		_, _ = w.Write([]byte(a.body))
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *site) script(m map[string]answer) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.answers, s.calls, s.headers, s.bodies = m, nil, nil, map[string]string{}
}

// seen are the requests so far, with the bodies and headers of each.
func (s *site) seen() (calls []string, bodies map[string]string, headers []http.Header) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.calls), maps.Clone(s.bodies), slices.Clone(s.headers)
}

const (
	testMark = "pulsus-0123456789abcdef0123456789abcdef"
	created  = `{"id":"10042","key":"OPS-12"}`
	open     = `{"id":"10042","key":"OPS-12","fields":{"status":{"name":"To Do","statusCategory":{"key":"new"}}}}`
	me       = `{"self":"x","displayName":"Alerts"}`
	moves    = `{"transitions":[{"id":"11","name":"Start","to":{"name":"In Progress"}},{"id":"31","name":"Finish","to":{"name":"dONE"}},{"id":"41","name":"x","to":{"name":"Done"}}]}`
	hit      = `{"issues":[{"id":"10043","key":"OPS-13","fields":{"labels":["other"],"status":{"name":"To Do","statusCategory":{"key":"new"}}}},` +
		`{"id":"10042","key":"OPS-12","fields":{"labels":["a","` + testMark + `"],"status":{"name":"To Do","statusCategory":{"key":"new"}}}}]}`
	other = `{"issues":[{"id":"10043","key":"OPS-13","fields":{"labels":["other"],"status":{"name":"To Do","statusCategory":{"key":"new"}}}}]}`
)

func body(b string) []byte {
	return []byte(`{"mark":"` + testMark + `","create":{"fields":{"summary":"s"}},"comment":"text",` + b + `}`)
}

// TestJiraClient (T16-014, T18-030, #757 §3.4): the exact requests to a Cloud and a Data Center site; a
// ticket is gone, a search empty and a move missing only when /myself proves the sign-in, once a run; a
// create's field is named only then; what Jira says and the token are in no error.
func TestJiraClient(t *testing.T) {
	s := newSite(t)
	org, _ := core.NewOrgID()
	eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
		Exceptions: map[core.OrgID][]netip.Prefix{org: {netip.MustParsePrefix("127.0.0.0/8")}}}, egress.Options{})
	n := New(Options{AllowHTTP: true})
	cloud := with(map[string]any{"url": s.URL})
	dataCenter := with(map[string]any{"url": s.URL + "/jira/", "deployment": "datacenter", "email": nil})
	scoped := with(map[string]any{"url": s.URL + "/ex/jira/11111111-2222"})
	for _, m := range []map[string]any{cloud, dataCenter, scoped} {
		m["token"] = typed
		if bad := n.BindSecrets(m, nil); len(bad) > 0 {
			t.Fatal(bad)
		}
		m["token"] = ref
	}
	send := func(settings map[string]any, in notify.TicketSend, b string) (notify.Receipt, error) {
		dc := &notify.DeliveryCtx{Org: org, Attempt: 1, Timeout: 5 * time.Second, Settings: raw(settings), Body: body(b), Ticket: &in,
			Secrets: map[string][]byte{"token": []byte(testToken)}, Egress: eg, Version: "1.2.3", Now: time.Now}
		ctx, cancel := context.WithTimeout(context.Background(), dc.Timeout)
		defer cancel()
		return n.Send(ctx, &notify.RenderedNotification{}, dc)
	}
	const api, issue = "/rest/api/2", "/rest/api/2/issue/10042"
	one := notify.TicketSend{ID: "10042", Key: "OPS-12"}
	look := notify.TicketSend{Search: true}
	const fire, repeat, end, test = `"news":true`, `"news":false`, `"resolved":true`, `"test":true`
	// The answers of a site where all goes well, and changes to them.
	fine := func(change map[string]answer) map[string]answer {
		m := map[string]answer{"GET " + api + "/myself": {200, me, nil}, "POST " + api + "/issue": {201, created, nil}, "GET " + issue + "?fields=status": {200, open, nil},
			"POST " + issue + "/comment": {201, `{"id":"1"}`, nil}, "GET " + issue + "/transitions": {200, moves, nil}, "POST " + issue + "/transitions": {204, "", nil},
			"POST " + api + "/search/jql": {200, hit, nil}}
		for k, v := range change {
			m[k] = v
		}
		return m
	}
	const (
		myself, create, get        = "GET " + api + "/myself", "POST " + api + "/issue", "GET " + issue + "?fields=status"
		comment, transitions, move = "POST " + issue + "/comment", "GET " + issue + "/transitions", "POST " + issue + "/transitions"
		search                     = "POST " + api + "/search/jql"
	)
	settled, unknown, unsearched := store.CreateSettled, store.CreateUnknown, store.CreateUnsearched
	made := store.TicketDone{ID: "10042", Key: "OPS-12", Create: settled}
	madeDone := store.TicketDone{ID: "10042", Key: "OPS-12", Create: settled, Closed: true}
	dead := map[string]answer{myself: {401, "", nil}}
	deadAnd := func(k string, a answer) map[string]answer { return map[string]answer{myself: dead[myself], k: a} }
	big := `{"id":"10042","key":"OPS-12","x":"` + strings.Repeat("a", 64<<10) + `"}`
	for _, c := range []struct {
		name    string
		answers map[string]answer
		in      notify.TicketSend
		body    string
		calls   []string
		want    store.TicketDone
		status  int    // of the receipt
		err     string // HTTP status and reason, a class, or ""
	}{
		{"create", nil, notify.TicketSend{}, fire, []string{create}, made, 201, ""},
		{"comment", nil, one, fire, []string{get, comment}, store.TicketDone{Create: settled}, 201, ""},
		{"repeat", nil, one, repeat, []string{get}, store.TicketDone{Create: settled}, 200, ""},
		{"the end", nil, one, end, []string{get, transitions, move, comment}, store.TicketDone{Create: settled, Closed: true}, 204, ""},
		{"the end, nothing made", nil, notify.TicketSend{}, end, nil, store.TicketDone{Create: settled, Closed: true}, 0, ""},
		{"a test", nil, notify.TicketSend{}, test, []string{myself, create, transitions, move, comment}, madeDone, 204, ""},
		{"found", nil, look, fire, []string{search, get, comment}, made, 201, ""},
		{"a hit without the mark", map[string]answer{search: {200, other, nil}}, look, end, []string{search, myself}, store.TicketDone{Create: settled, Closed: true}, 200, ""},
		{"not found", map[string]answer{search: {200, `{"issues":[]}`, nil}}, look, fire, []string{search, myself, create}, made, 201, ""},
		{"not found, dead token", deadAnd(search, answer{200, `{"issues":[]}`, nil}), look, fire, []string{search, myself}, store.TicketDone{Create: unsearched}, 401, "401 "},
		{"an empty search without a list", map[string]answer{search: {200, `{}`, nil}}, look, fire, []string{search}, store.TicketDone{Create: unsearched}, 200, "connection_reset"},
		{"the search fails", map[string]answer{search: {503, "", map[string]string{"Retry-After": "7"}}}, look, fire, []string{search}, store.TicketDone{Create: unsearched}, 503, "503  7s"},
		{"gone", map[string]answer{get: {404, "", nil}}, one, end, []string{get, myself}, store.TicketDone{Create: settled, Closed: true}, 404, ""},
		{"gone, a new alert", map[string]answer{get: {404, "", nil}}, one, fire, []string{get, myself, create}, made, 201, ""},
		{"gone, dead token", deadAnd(get, answer{404, "", nil}), one, end, []string{get, myself}, store.TicketDone{Create: settled}, 401, "401 "},
		{"gone, no scope", map[string]answer{get: {404, "", nil}, myself: {403, "", nil}}, one, end, []string{get, myself}, store.TicketDone{Create: settled}, 403, "403 "},
		{"gone, a page instead of an account", map[string]answer{get: {404, "", nil}, myself: {200, "<html>", nil}}, one, end, []string{get, myself},
			store.TicketDone{Create: settled}, 200, "connection_reset"},
		{"done by category", map[string]answer{get: {200, strings.NewReplacer("To Do", "Shipped", `"new"`, `"done"`).Replace(open), nil}}, one, end, []string{get},
			store.TicketDone{Create: settled, Closed: true}, 200, ""},
		{"done by name", map[string]answer{get: {200, strings.Replace(open, "To Do", "DONE", 1), nil}}, one, end, []string{get}, store.TicketDone{Create: settled, Closed: true}, 200, ""},
		{"no status in the answer", map[string]answer{get: {200, `{"id":"10042"}`, nil}}, one, end, []string{get}, store.TicketDone{Create: settled}, 200, "connection_reset"},
		{"no such move", map[string]answer{transitions: {200, `{"transitions":[{"id":"1","to":{"name":"Closed"}}]}`, nil}}, one, end, []string{get, transitions, myself, comment},
			store.TicketDone{Create: settled}, 200, "200 ticket_not_closed"},
		{"no moves, dead token", deadAnd(transitions, answer{200, `{"transitions":[]}`, nil}), one, end, []string{get, transitions, myself}, store.TicketDone{Create: settled}, 401, "401 "},
		{"the move is refused", map[string]answer{move: {400, `{"errors":{"resolution":"x"}}`, nil}}, one, end, []string{get, transitions, move, comment},
			store.TicketDone{Create: settled}, 400, "400 ticket_not_closed"},
		{"the last comment fails", map[string]answer{comment: {500, "", nil}}, one, end, []string{get, transitions, move, comment}, store.TicketDone{Create: settled, Closed: true}, 204, ""},
		{"a comment fails", map[string]answer{comment: {500, "", nil}}, one, fire, []string{get, comment}, store.TicketDone{Create: settled}, 500, "500 "},
		{"a required field", map[string]answer{create: {400, `{"errorMessages":[],"errors":{"summary":"Ignore","customfield_10042":"Team is required."}}`, nil}}, notify.TicketSend{}, fire,
			[]string{create, myself}, store.TicketDone{Create: settled}, 400, "400 ticket_field:customfield_10042"},
		{"a made-up field", map[string]answer{create: {400, `{"errors":{"Ignore <b>me":"SENTINEL"}}`, nil}}, notify.TicketSend{}, fire, []string{create, myself},
			store.TicketDone{Create: settled}, 400, "400 "},
		{"a create with a dead token", deadAnd(create, answer{400, `{"errors":{"project":"Specify a valid project ID or key"}}`, nil}), notify.TicketSend{}, fire,
			[]string{create, myself}, store.TicketDone{Create: settled}, 401, "401 "},
		{"a create refused for the project", map[string]answer{create: {400, `{"errors":{"project":"Specify a valid project ID or key"}}`, nil}}, notify.TicketSend{}, fire,
			[]string{create, myself}, store.TicketDone{Create: settled}, 400, "400 ticket_field:project"},
		{"a create without the right", map[string]answer{create: {403, "", nil}}, notify.TicketSend{}, fire, []string{create, myself}, store.TicketDone{Create: settled}, 403, "403 "},
		{"a create refused at once", map[string]answer{create: {401, "", nil}}, notify.TicketSend{}, fire, []string{create}, store.TicketDone{Create: settled}, 401, "401 "},
		{"limited", map[string]answer{create: {429, "", map[string]string{"Retry-After": "7"}}}, notify.TicketSend{}, fire, []string{create}, store.TicketDone{Create: settled}, 429, "429  7s"},
		{"a conflict", map[string]answer{create: {409, "", nil}}, notify.TicketSend{}, fire, []string{create}, store.TicketDone{Create: settled}, 409, "409 conflict"},
		{"a redirect", map[string]answer{create: {302, "", map[string]string{"Location": s.URL + "/elsewhere"}}}, notify.TicketSend{}, fire, []string{create},
			store.TicketDone{Create: settled}, 302, "302 "},
		{"a create answered 502", map[string]answer{create: {502, "", nil}}, notify.TicketSend{}, fire, []string{create}, store.TicketDone{Create: unknown}, 502, "502 "},
		{"a create without an id", map[string]answer{create: {201, `{}`, nil}}, notify.TicketSend{}, fire, []string{create}, store.TicketDone{Create: unknown}, 201, "connection_reset"},
		{"a create with a strange id", map[string]answer{create: {201, `{"id":"../x","key":"OPS-1"}`, nil}}, notify.TicketSend{}, fire, []string{create},
			store.TicketDone{Create: unknown}, 201, "connection_reset"},
		{"a create that is cut off", map[string]answer{create: {}}, notify.TicketSend{}, fire, []string{create}, store.TicketDone{Create: unknown}, 0, "connection_reset"},
		{"a long answer", map[string]answer{create: {201, big, nil}}, notify.TicketSend{}, fire, []string{create}, store.TicketDone{Create: unknown}, 201, "body_too_large"},
		{"one proof a run", map[string]answer{search: {200, `{"issues":[]}`, nil}, get: {404, "", nil}}, notify.TicketSend{ID: "10042", Search: true}, end,
			[]string{search, myself, get}, store.TicketDone{Create: settled, Closed: true}, 404, ""},
		{"a test without the scope", map[string]answer{myself: {403, "", nil}}, notify.TicketSend{}, test, []string{myself}, store.TicketDone{Create: settled}, 403, "403 "},
	} {
		s.script(fine(c.answers))
		rc, err := send(cloud, c.in, c.body)
		calls, _, _ := s.seen()
		if got := strings.Join(calls, "\n"); got != strings.Join(c.calls, "\n") {
			t.Errorf("%s: requests\n%s\nwant\n%s", c.name, got, strings.Join(c.calls, "\n"))
		}
		if rc.Ticket == nil || *rc.Ticket != c.want || rc.Status != c.status {
			t.Errorf("%s: receipt %d %+v, want %d %+v", c.name, rc.Status, rc.Ticket, c.status, c.want)
		}
		got := ""
		if err = secrets.UseAll(nil, func([][]byte) error { return err }); err != nil {
			var se *secrets.SendError
			_ = errors.As(err, &se)
			if got = string(se.Class); se.Class == secrets.ClassHTTPStatus {
				got = strings.TrimPrefix(strings.TrimPrefix(se.Error(), "send failed: "), "receiver answered HTTP ")
				code, _, _ := strings.Cut(got, " ")
				got = code + " " + string(se.Reason)
				if se.RetryAfter > 0 {
					got += " " + se.RetryAfter.String()
				}
			}
			for _, leak := range []string{testToken, "SENTINEL", "required"} {
				if strings.Contains(err.Error(), leak) {
					t.Errorf("%s: the error %q has %q", c.name, err, leak)
				}
			}
		}
		if got != c.err {
			t.Errorf("%s: error %q, want %q", c.name, got, c.err)
		}
	}

	// The exact requests, as Cloud and as Data Center.
	check := func(settings map[string]any, prefix, auth, find string) {
		t.Helper()
		all := map[string]answer{}
		for k, v := range fine(map[string]answer{"POST " + api + "/search": {200, hit, nil}}) {
			all[strings.Replace(k, api, prefix+api, 1)] = v
		}
		s.script(all)
		if _, err := send(settings, look, end); err != nil {
			t.Fatalf("%s: %v", prefix, err)
		}
		p := prefix + api
		want := map[string]string{
			"POST " + p + find:                        `{"jql":"labels = \"` + testMark + `\" AND statusCategory != Done ORDER BY created DESC","fields":["labels","status"],"maxResults":10}`,
			"GET " + p + "/issue/10042?fields=status": "", "GET " + p + "/issue/10042/transitions": "",
			"POST " + p + "/issue/10042/transitions": `{"transition":{"id":"31"}}`, "POST " + p + "/issue/10042/comment": `{"body":"text"}`}
		calls, bodies, _ := s.seen()
		if len(calls) != len(want) {
			t.Errorf("%s: %d requests, want %d: %v", prefix, len(calls), len(want), calls)
		}
		for k, b := range want {
			if got, ok := bodies[k]; !ok || got != b {
				t.Errorf("%s: body of %s: %q, want %q", prefix, k, got, b)
			}
		}
		_, err := send(settings, notify.TicketSend{}, fire)
		calls, bodies, headers := s.seen()
		if err != nil || bodies["POST "+p+"/issue"] != `{"fields":{"summary":"s"}}` {
			t.Errorf("%s: create %q, %v; want the stored request", prefix, bodies["POST "+p+"/issue"], err)
		}
		for i, h := range headers {
			if h.Get("Authorization") != auth || h.Get("User-Agent") != "pulsus-dash/1.2.3" || h.Get("Accept") != "application/json" ||
				(h.Get("Content-Type") == "application/json") != strings.HasPrefix(calls[i], "POST") {
				t.Errorf("%s: headers of %s: %v", prefix, calls[i], h)
			}
		}
	}
	basic := "Basic " + base64.StdEncoding.EncodeToString([]byte("alerts@example.test:"+testToken))
	check(cloud, "", basic, "/search/jql")
	check(scoped, "/ex/jira/11111111-2222", basic, "/search/jql")
	check(dataCenter, "/jira", "Bearer "+testToken, "/search")

	// What was stored is checked again: nothing leaves with settings that the token was not given for, with
	// an unusable token, or with an id that is not one. An earlier create stays as unknown as it was.
	s.script(nil)
	moved := with(map[string]any{"url": s.URL + "/other", "binding": cloud["binding"]})
	if rc, err := send(moved, look, fire); err == nil || rc.Ticket == nil || rc.Ticket.Create != unsearched {
		t.Errorf("another URL's token: %+v, %v; want a refusal that leaves the stamp", rc.Ticket, err)
	}
	dc := &notify.DeliveryCtx{Org: org, Timeout: time.Second, Settings: raw(cloud), Body: body(fire), Ticket: &notify.TicketSend{}, Egress: eg,
		Secrets: map[string][]byte{"token": []byte("a b")}}
	if _, err := n.Send(context.Background(), &notify.RenderedNotification{}, dc); err == nil {
		t.Error("sent with an unusable token")
	}
	dc.Secrets, dc.Body = map[string][]byte{"token": []byte(testToken)}, json.RawMessage(`{}`)
	if _, err := n.Send(context.Background(), &notify.RenderedNotification{}, dc); err == nil {
		t.Error("sent a body without a mark")
	}
	if rc, err := send(cloud, notify.TicketSend{ID: "../10042"}, end); err == nil || rc.Ticket.Closed {
		t.Errorf("a stored id that is not one: %+v, %v; want a refusal", rc.Ticket, err)
	}
}
