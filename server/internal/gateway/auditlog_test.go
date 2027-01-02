package gateway

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"
	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The enums of the API are core.AuditActions: an action, a kind or a change that one of them lacks fails here.
func TestAuditEnums(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Components struct {
			Schemas map[string]struct {
				Enum       []string `yaml:"enum"`
				Properties map[string]struct {
					Enum []string `yaml:"enum"`
				} `yaml:"properties"`
			} `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	want := map[string][]string{}
	for _, a := range core.AuditActions {
		want["AuditAction"] = append(want["AuditAction"], a.Name)
		want["AuditKind"] = append(want["AuditKind"], a.Resource)
		want["AuditChange"] = append(want["AuditChange"], string(a.Change))
	}
	set := func(s []string) []string { return slices.Compact(slices.Sorted(slices.Values(s))) }
	for name, w := range want {
		if got := doc.Components.Schemas[name].Enum; !slices.Equal(set(got), set(w)) || len(got) != len(set(got)) {
			t.Errorf("%s:\n%v\nwant\n%v", name, got, set(w))
		}
	}
	if got := doc.Components.Schemas["AuditEntry"].Properties["change"].Enum; !slices.Equal(set(got), set(want["AuditChange"])) {
		t.Errorf("the change of an entry: %v", got)
	}
}

func TestAuditQuery(t *testing.T) {
	id := uuid.New()
	at := func(ms int64) time.Time { return time.UnixMilli(ms).UTC() }
	for q, want := range map[string]core.AuditFilter{
		"":                     {},
		"actor=" + id.String(): {Actor: id},
		"token=" + id.String() + "&from=0&to=1000":          {Token: id, From: at(0), To: at(1000)},
		"change=alert&change=create&kind=silence&kind=user": {Changes: []core.AuditChange{"alert", "create"}, Kinds: []string{"silence", "user"}},
		"resource=board:b-1&subject=" + id.String():         {Resource: &core.AuditResource{Kind: "board", ID: "b-1"}, Subject: id},
		"resource=alert_instance:r:1":                       {Resource: &core.AuditResource{Kind: "alert_instance", ID: "r:1"}},
		"before=1767225600123456":                           {Before: time.UnixMicro(1767225600123456).UTC()},
	} {
		v, _ := url.ParseQuery(q)
		if f, limit, e := auditQuery(v); e != nil || limit != 50 || !reflect.DeepEqual(f, want) {
			t.Errorf("%s: %+v, %d, %v; want %+v", q, f, limit, e, want)
		}
	}
	for q, param := range map[string]string{"actor=ada": "actor", "actor=": "actor", "token=" + uuid.Nil.String(): "token", "subject=1": "subject", "change=burn": "change", "kind=": "kind", "kind=boards": "kind",
		"resource=board": "resource", "resource=x:1": "resource", "resource=board:": "resource", "resource=board:%ff": "resource", "resource=board:%00": "resource", "actor=%ff": "actor", "subject=%ff": "subject", "token=%ff": "token", "kind=%ff": "kind", "change=%ff": "change", "before=%ff": "before", "from=-1": "from", "to=soon": "to", "before=0": "before", "before=01": "before", "before=99999999999999999999": "before",
		"limit=0": "limit", "limit=201": "limit", "limit=1&limit=2": "limit"} {
		v, _ := url.ParseQuery(q)
		if _, _, e := auditQuery(v); e == nil || (*e.body.Fields)[0].MessageKey != "audit."+param+".invalid" || (*e.body.Fields)[0].Pointer != "/"+param {
			t.Errorf("%s: %+v, want audit.%s.invalid", q, e, param)
		}
	}
}

// auditStub answers every read with err, and an export with pages if there are any.
type auditStub struct {
	err   error
	check func(q core.AuditCheckQuery) (core.AuditCheck, error)
	pages func(f core.AuditFilter, format string) core.AuditPages
	copy  core.AuditCopy
}

func (s auditStub) AuditCopy(context.Context, *core.RequestCtx) (core.AuditCopy, error) {
	return s.copy, s.err
}

// Of the copy there is only what there is to say.
func TestAuditCopyRoute(t *testing.T) {
	at := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)
	for want, c := range map[string]core.AuditCopy{
		`{"on":false}`: {},
		`{"on":true}`:  {On: true},
		`{"copiedTo":"2026-12-27T09:00:00Z","on":true,"skipped":3}`: {On: true, To: at, Skipped: 3},
		`{"copiedTo":"2026-12-27T09:00:00Z","failingSince":"2026-12-27T09:02:00Z","on":true,"reason":"denied","waiting":{"count":1000,"orMore":true,"since":"2026-12-27T09:01:00Z"}}`: {On: true, To: at,
			Waiting: 1000, OrMore: true, Since: at.Add(time.Minute), Failing: at.Add(2 * time.Minute), Why: core.AuditCopyDenied},
		`{"entry":"1798362000123456","failingSince":"2026-12-27T09:00:00Z","on":true,"reason":"mask"}`: {On: true, Failing: at, Why: core.AuditCopyMask, Entry: time.UnixMicro(1798362000123456)},
	} {
		w := httptest.NewRecorder()
		New(Deps{Org: core.OrgID(uuid.New()), AuditLog: auditStub{copy: c}}).ServeHTTP(w, httptest.NewRequest("GET", auditRoute+"/copy", nil))
		if got := strings.TrimSpace(w.Body.String()); w.Code != 200 || got != want {
			t.Errorf("%d %s, want %s", w.Code, got, want)
		}
	}
}

func (s auditStub) AuditEntries(context.Context, *core.RequestCtx, core.AuditFilter, int) ([]core.AuditView, bool, error) {
	return nil, false, s.err
}

func (s auditStub) AuditEntry(context.Context, *core.RequestCtx, time.Time) (core.AuditView, error) {
	return core.AuditView{}, s.err
}

// Both routes say when a read took too long, and nothing else of why one failed.
func TestAuditUnavailable(t *testing.T) {
	for reason, err := range map[string]error{`"hint":{"reason":"audit.slow"}`: fmt.Errorf("auditlog: %w: %w", core.ErrAuditSlow, errors.New("57014")), `"message":"` + msgUnavailable + `"`: errors.New("57014")} {
		h := New(Deps{AuditLog: auditStub{err: err}, Org: core.OrgID(uuid.New())})
		for _, path := range []string{auditRoute, auditRoute + "/1767225600123456", auditRoute + "/copy"} {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
			if w.Code != 503 || !strings.Contains(w.Body.String(), reason) || strings.Contains(w.Body.String(), "57014") {
				t.Errorf("%s: %d %s, want %s", path, w.Code, w.Body, reason)
			}
		}
	}
}

func (s auditStub) AuditCheck(_ context.Context, _ *core.RequestCtx, q core.AuditCheckQuery) (core.AuditCheck, error) {
	if s.check != nil {
		return s.check(q)
	}
	return core.AuditCheck{}, s.err
}

// The answer of a check has what there is, a fault is in the server's log too, a second check has to wait, and what isn't an id is told.
func TestAuditCheckRoute(t *testing.T) {
	var out bytes.Buffer
	var c core.AuditCheck
	var asked core.AuditCheckQuery
	var wait, begun chan struct{}
	var fails error
	h := New(Deps{Org: core.OrgID(uuid.New()), Logger: slog.New(slog.NewJSONHandler(&out, nil)), AuditLog: auditStub{check: func(q core.AuditCheckQuery) (core.AuditCheck, error) {
		if wait != nil {
			begun <- struct{}{}
			<-wait
		}
		asked = q
		return c, fails
	}}})
	ask := func(body string, status int, want string) {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("POST", auditRoute+"/check", strings.NewReader(body)))
		if w.Code != status || !strings.Contains(w.Body.String(), want) {
			t.Errorf("%q: %d %s, want %d %s", body, w.Code, w.Body, status, want)
		}
	}
	ask("", 200, `{"checked":0}`)
	at := time.UnixMicro(1767225600123456).UTC()
	c = core.AuditCheck{From: at, To: at, Next: at, Checked: 1, Start: core.AuditFirst, Hash: []byte{1, 0xab}}
	ask("{}", 200, `{"checked":1,"from":"2026-01-01T00:00:00.123456Z","hash":"01ab","next":"1767225600123456","start":"first","to":"2026-01-01T00:00:00.123456Z"}`)
	c = core.AuditCheck{Broken: &core.AuditBreak{Why: core.AuditGap, At: at.Add(time.Microsecond), After: at}}
	ask(`{"after":"1767225600123456"}`, 200, `"broken":{"after":"1767225600123456","at":"2026-01-01T00:00:00.123457Z","id":"1767225600123457","why":"gap"}`)
	if !strings.Contains(out.String(), `"msg":"audit_chain_broken","why":"gap","entry":"1767225600123457"`) {
		t.Errorf("the log: %s", out.String())
	}
	c = core.AuditCheck{From: at, To: at, Checked: 1, Expected: at, Unclear: core.AuditSome{Count: 21, At: []time.Time{at}}, Late: core.AuditSome{Count: 1, At: []time.Time{at.Add(time.Microsecond)}}}
	hash := strings.Repeat("0a", 32)
	ask(`{"expect":"`+hash+`"}`, 200, `{"checked":1,"expected":"1767225600123456","from":"2026-01-01T00:00:00.123456Z","late":{"count":1,"ids":["1767225600123457"]},"to":"2026-01-01T00:00:00.123456Z","unclear":{"count":21,"ids":["1767225600123456"]}}`)
	if hex.EncodeToString(asked.Expect) != hash {
		t.Errorf("asked for %x", asked.Expect)
	}
	for _, bad := range []string{"", "0a", hash + "0a", strings.Repeat("0g", 32)} {
		ask(`{"expect":"`+bad+`"}`, 400, `"message_key":"audit.expect.invalid","pointer":"/expect"`)
	}
	c = core.AuditCheck{Broken: &core.AuditBreak{Why: core.AuditGap, At: at}}
	for _, body := range []string{`{"after":1}`, `{"from":"1"}`, `[]`, `{} {}`} {
		ask(body, 400, "audit.check.invalid")
	}
	ask(`{"after":"x"}`, 400, `"message_key":"audit.after.invalid","pointer":"/after"`)
	fails = core.ErrAuditAfter
	ask(`{"after":"1"}`, 400, "audit.after.invalid")
	fails = fmt.Errorf("x: %w", core.ErrAuditSlow)
	ask("", 503, "audit.slow")
	fails, wait, begun = nil, make(chan struct{}), make(chan struct{})
	done := make(chan struct{})
	go func() { ask("", 200, "gap"); close(done) }()
	select {
	case <-begun:
	case <-done:
		t.Fatal("the check wasn't asked")
	}
	ask("", 429, "audit.check.busy")
	close(wait)
	<-done
}

func (s auditStub) AuditExport(_ context.Context, _ *core.RequestCtx, f core.AuditFilter, format string) (core.AuditPages, error) {
	if s.pages == nil {
		return nil, s.err
	}
	return s.pages(f, format), nil
}

// auditServer serves the routes over a real connection with the bounds given.
func auditServer(t *testing.T, times auditTimes, pages func(f core.AuditFilter, format string) core.AuditPages, with ...func(*Deps)) *httptest.Server {
	t.Helper()
	d := Deps{AuditLog: auditStub{pages: pages}, Org: core.OrgID(uuid.New()), audits: times}
	for _, f := range with {
		f(&d)
	}
	srv := httptest.NewUnstartedServer(New(d))
	srv.Config.ErrorLog = log.New(io.Discard, "", 0)
	srv.Start()
	t.Cleanup(srv.Close)
	return srv
}

func auditView(n int) core.AuditView {
	return core.AuditView{AuditEvent: core.AuditEvent{At: time.UnixMicro(int64(n)).UTC(), Actor: core.Actor{Kind: core.ActorSystem}, Action: "secret.set", ResourceKind: "secret", ResourceID: "s", Diff: []byte(`{"n": 1}`)},
		Change: core.AuditCreate, HasDiff: true}
}

// getExport asks for an export and reads it to its end; err says that it was cut off.
func getExport(t *testing.T, srv *httptest.Server, query string, kv ...string) (*http.Response, string, error) {
	t.Helper()
	r, err := http.NewRequestWithContext(t.Context(), "GET", srv.URL+auditRoute+"/export?"+query, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i+1 < len(kv); i += 2 {
		r.Header.Set(kv[i], kv[i+1])
	}
	res, err := srv.Client().Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	b, err := io.ReadAll(res.Body)
	return res, string(b), err
}

// The two forms: a table whose cells no spreadsheet takes for a formula, also one that splits at semicolons, and lines of JSON, each the entry as GET /audit/{id} has it. Both end with a line that says that the file is whole, and how many entries it has.
func TestAuditExportForms(t *testing.T) {
	v := auditView(7)
	v.Name, v.Version, v.ResourceID, v.RequestID, v.Diff = "=1+1;b;=2;\"-3", 3, "-2", "@cmd", []byte(`{"text": "a \"quote\",\n<b>"}`)
	v.Actor = core.Actor{Kind: core.ActorUser, ID: uuid.UUID{1}, Name: "+49 \"Ada\",\n@Lovelace\n\"=1", Token: uuid.UUID{2}, TokenName: "\tt", Address: netip.MustParseAddr("192.0.2.7")}
	v.Owner = &core.AuditOwner{ID: uuid.UUID{3}, Name: "=Ada"}
	plain := auditView(6)
	plain.Name = "a=b"
	var filter core.AuditFilter
	srv := auditServer(t, auditTimes{}, func(f core.AuditFilter, format string) core.AuditPages {
		filter = f
		left := [][]core.AuditView{{v}, {plain}}
		return func(context.Context) ([]core.AuditView, bool, error) {
			page := left[0]
			left = left[1:]
			return page, len(left) > 0, nil
		}
	})
	res, body, err := getExport(t, srv, "format=csv&change=create&before=8&from=1000")
	if err != nil || res.StatusCode != 200 || res.Header.Get("Content-Type") != "text/csv; charset=utf-8" || res.Header.Get("Content-Disposition") != `attachment; filename="audit-log.csv"` {
		t.Fatalf("csv: %d %v %v", res.StatusCode, res.Header, err)
	}
	if want := (core.AuditFilter{Changes: []core.AuditChange{"create"}, From: time.UnixMilli(1000).UTC(), Before: time.UnixMicro(8).UTC()}); !reflect.DeepEqual(filter, want) {
		t.Errorf("the filter %+v, want %+v", filter, want)
	}
	rows, err := csv.NewReader(strings.NewReader(body)).ReadAll()
	want := [][]string{{"id", "time", "actor_kind", "actor_id", "actor", "token_id", "token", "address", "action", "change", "resource_kind", "resource_id", "subject", "resource", "owner", "version", "request_id", "diff"},
		{"7", "1970-01-01T00:00:00.000007Z", "user", uuid.UUID{1}.String(), "'+49 \"Ada\",\n'@Lovelace\n'\"=1", uuid.UUID{2}.String(), "'\tt", "192.0.2.7", "secret.set", "create", "secret", "'-2", "", "'=1+1;b;'=2;'\"-3", "'=Ada", "3", "'@cmd", `{"text": "a \"quote\",\n<b>"}`},
		{"6", "1970-01-01T00:00:00.000006Z", "system", "", "System", "", "", "", "secret.set", "create", "secret", "s", "", "a=b", "", "", "", `{"n": 1}`},
		append([]string{"end", "2"}, make([]string, 16)...)}
	if err != nil || !reflect.DeepEqual(rows, want) {
		t.Errorf("csv:\n%q\nwant\n%q, %v", rows, want, err)
	}
	res, body, err = getExport(t, srv, "format=jsonl")
	lines := strings.Split(body, "\n")
	one, _ := json.Marshal(toAPIAudit(v))
	if err != nil || res.Header.Get("Content-Type") != "application/x-ndjson" || res.Header.Get("Content-Disposition") != `attachment; filename="audit-log.jsonl"` || len(lines) != 4 || lines[0] != string(one) || lines[2] != `{"end":true,"entries":2}` || lines[3] != "" {
		t.Errorf("json lines: %v %v\n%s", res.Header, err, body)
	}
}

func TestAuditExportRefused(t *testing.T) {
	srv := auditServer(t, auditTimes{}, func(core.AuditFilter, string) core.AuditPages {
		return func(context.Context) ([]core.AuditView, bool, error) { return nil, false, core.ErrAuditSlow }
	})
	for q, want := range map[string]string{"": "audit.format.invalid", "format=xml": "audit.format.invalid", "format=csv&format=csv": "audit.format.invalid", "format=csv&limit=5": "audit.limit.invalid", "format=csv&kind=x": "audit.kind.invalid"} {
		if res, body, _ := getExport(t, srv, q); res.StatusCode != 400 || !strings.Contains(body, want) {
			t.Errorf("%q: %d %s, want %s", q, res.StatusCode, body, want)
		}
	}
	// The page of another site, or of another host of ours, can't make a browser write entries and read the whole log.
	for _, site := range []string{"cross-site", "same-site"} {
		if res, body, _ := getExport(t, srv, "format=csv", "Sec-Fetch-Site", site); res.StatusCode != 403 || !strings.Contains(body, "cross_origin") {
			t.Errorf("%s: %d %s", site, res.StatusCode, body)
		}
	}
	// Until the first byte is out it can say what is wrong.
	// A page of ours asks, somebody who typed or kept the address, and a program.
	for _, site := range []string{"same-origin", "none", ""} {
		if res, body, _ := getExport(t, srv, "format=csv", "Sec-Fetch-Site", site); res.StatusCode != 503 || !strings.Contains(body, "audit.slow") || res.Header.Get("Content-Disposition") != "" {
			t.Errorf("a first read that took too long: %d %v %s", res.StatusCode, res.Header, body)
		}
	}
}

// freePlace asks again until the export before has given its place back, which may be a moment after its caller saw the end.
func freePlace(ask func() bool) {
	for range 200 {
		if ask() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// unit:audit-export-broken: an export that can't go on is cut off, so that nobody takes it for a whole one, and the next one has its place: the database goes, the time is over, whoever asked
// reads no more or goes away. While one runs, a second one is told to wait.
func TestAuditExportBrokenOff(t *testing.T) {
	big := auditView(1)
	big.Diff = []byte(`"` + strings.Repeat("0123456789abcdef", 1<<16) + `"`)
	more := func(ctx context.Context) ([]core.AuditView, bool, error) {
		return []core.AuditView{auditView(2)}, true, ctx.Err()
	}
	for name, c := range map[string]struct {
		times auditTimes
		next  func(n int) core.AuditPages
	}{
		"the database goes": {auditTimes{}, func(n int) core.AuditPages {
			if n > 1 {
				return func(context.Context) ([]core.AuditView, bool, error) { return nil, false, errors.New("gone") }
			}
			return more
		}},
		"the time is over": {auditTimes{whole: 100 * time.Millisecond}, func(int) core.AuditPages { return more }},
	} {
		t.Run(name, func(t *testing.T) {
			srv := auditServer(t, c.times, func(core.AuditFilter, string) core.AuditPages {
				n := 0
				return func(ctx context.Context) ([]core.AuditView, bool, error) { n++; return c.next(n)(ctx) }
			})
			for _, q := range []string{"format=jsonl", "format=csv"} {
				for _, coding := range []string{"gzip", "identity"} {
					var res *http.Response
					var body string
					var err error
					freePlace(func() bool {
						res, body, err = getExport(t, srv, q, "Accept-Encoding", coding)
						return res.StatusCode != 429
					})
					if res.StatusCode != 200 || err == nil || body == "" || strings.Contains(body, `"end"`) || strings.Contains(body, "\nend,") {
						t.Errorf("%s, %s: %d, %d bytes, %v; want it cut off", q, coding, res.StatusCode, len(body), err)
					}
				}
				// To HTTP/1.0 the end of the connection is the end of the file.
				var head string
				var err error
				freePlace(func() bool {
					head, _, err = exportHTTP10(t, srv, q)
					return !strings.HasPrefix(head, "HTTP/1.0 429")
				})
				if !strings.HasPrefix(head, "HTTP/1.0 200") || !errors.Is(err, syscall.ECONNRESET) {
					t.Errorf("%s over HTTP/1.0: %q, %v; want the connection reset", q, head, err)
				}
			}
		})
	}
	said := &logged{}
	srv := auditServer(t, auditTimes{piece: 200 * time.Millisecond}, func(core.AuditFilter, string) core.AuditPages {
		return func(ctx context.Context) ([]core.AuditView, bool, error) {
			return []core.AuditView{big}, true, ctx.Err()
		}
	}, func(d *Deps) { d.Logger = slog.New(slog.NewTextHandler(said, nil)) })
	begin := func() (*http.Response, context.CancelFunc) {
		ctx, cancel := context.WithCancel(t.Context())
		r, _ := http.NewRequestWithContext(ctx, "GET", srv.URL+auditRoute+"/export?format=jsonl", nil)
		r.Header.Set("Accept-Encoding", "identity") // zipped, much of it fits the buffers on the way
		for range 200 {
			res, err := srv.Client().Do(r)
			if err != nil {
				t.Fatal(err)
			}
			if res.StatusCode == 200 {
				return res, cancel
			}
			_ = res.Body.Close()
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal("the place wasn't given back")
		return nil, cancel
	}
	// Each of these gets its place, so the one before has ended.
	for range 2 {
		_, cancel := begin() // reads nothing at all
		defer cancel()
	}
	res, cancel := begin()
	if n := strings.Count(said.String(), "msg=audit_export_cut reason=stopped_reading"); n != 2 {
		t.Errorf("%d of the two that read nothing are in the log:\n%s", n, said)
	}
	stop := make(chan struct{})
	go func() { _, _ = io.Copy(io.Discard, res.Body); close(stop) }()
	if res, body, _ := getExport(t, srv, "format=csv"); res.StatusCode != 429 || !strings.Contains(body, "audit.export.busy") || res.Header.Get("Retry-After") == "" {
		t.Errorf("a second one at once: %d %v %s", res.StatusCode, res.Header, body)
	}
	cancel()
	<-stop
	res, cancel = begin()
	cancel()
	_ = res.Body.Close()
	if n := strings.Count(said.String(), "audit_export_cut"); n != 2 {
		t.Errorf("who went away is in the log too:\n%s", said)
	}
}

// logged is a log that is written while it is read.
type logged struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *logged) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *logged) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// exportHTTP10 asks for an export as a proxy does that speaks HTTP/1.0 to the server.
func exportHTTP10(t *testing.T, srv *httptest.Server, query string) (head, body string, err error) {
	t.Helper()
	c, err := net.Dial("tcp", srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	if _, err := io.WriteString(c, "GET "+auditRoute+"/export?"+query+" HTTP/1.0\r\nHost: dash.test\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(c)
	head, body, _ = strings.Cut(string(b), "\r\n\r\n")
	return head, body, err
}

// A whole export over HTTP/1.0 ends as any answer does.
func TestAuditExportHTTP10(t *testing.T) {
	srv := auditServer(t, auditTimes{}, func(core.AuditFilter, string) core.AuditPages {
		n := 0
		return func(context.Context) ([]core.AuditView, bool, error) {
			n++
			return []core.AuditView{auditView(n)}, n < 3, nil
		}
	})
	if head, body, err := exportHTTP10(t, srv, "format=csv"); err != nil || !strings.HasPrefix(head, "HTTP/1.0 200") || !strings.HasSuffix(body, "\nend,3,,,,,,,,,,,,,,,,\n") {
		t.Errorf("%q, %v\n%s", head, err, body)
	}
}

// unit:audit-export-stopping: a server that stops cuts a running export at once, also one whose caller reads nothing, so that it holds no roll up, and says so in its log.
func TestAuditExportStopping(t *testing.T) {
	big := auditView(1)
	big.Diff = []byte(`"` + strings.Repeat("0123456789abcdef", 1<<16) + `"`)
	for _, reads := range []bool{true, false} {
		said, out := &logged{}, make(chan struct{}, 1)
		stopping, stop := context.WithCancel(t.Context())
		defer stop()
		srv := auditServer(t, auditTimes{}, func(core.AuditFilter, string) core.AuditPages {
			return func(ctx context.Context) ([]core.AuditView, bool, error) {
				select {
				case out <- struct{}{}:
				default:
				}
				return []core.AuditView{big}, true, ctx.Err()
			}
		}, func(d *Deps) { d.Logger, d.Stopping = slog.New(slog.NewTextHandler(said, nil)), stopping })
		r, _ := http.NewRequestWithContext(t.Context(), "GET", srv.URL+auditRoute+"/export?format=jsonl", nil)
		r.Header.Set("Accept-Encoding", "identity")
		res, err := srv.Client().Do(r)
		if err != nil || res.StatusCode != 200 {
			t.Fatal(res, err)
		}
		end := make(chan error, 1)
		if reads {
			go func() { _, err := io.Copy(io.Discard, res.Body); end <- err }()
		}
		for idle := false; !idle; { // until it waits for the caller, or for a moment while the caller reads
			select {
			case <-out:
				idle = reads
			case <-time.After(500 * time.Millisecond):
				idle = true
			}
		}
		stop()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		if err := srv.Config.Shutdown(ctx); err != nil {
			_ = res.Body.Close()
			t.Fatalf("reads %t: the server doesn't stop: %v", reads, err)
		}
		if reads {
			if err := <-end; err == nil {
				t.Error("the file looks whole")
			}
		}
		_ = res.Body.Close()
		if !strings.Contains(said.String(), "msg=audit_export_cut reason=server_stopping") {
			t.Errorf("reads %t: not in the log: %s", reads, said)
		}
	}
}
