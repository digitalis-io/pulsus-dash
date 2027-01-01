//go:build itest

package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:api-guide: the examples of the API guide (docs/api) run as they stand there, in bash with curl and jq, with an access token
// (#60), first with sign-in off and then with it on. Of a page all sh blocks run in one shell, in order; any failure fails the test.
// A json block right after a sh block is what that block prints: the values differ, the fields and their types don't.
// A block marked "sh hand" isn't run; only its syntax is checked.

const (
	guideDir     = "../../../docs/api"
	guideAddress = "https://pulsusix.example.com"
)

type guideBlock struct {
	info, text string
	line       int
	// answer is the text of the json block that follows, "" for none.
	answer string
}

// guideBlocks are the fenced blocks of a page.
func guideBlocks(t *testing.T, page string) []guideBlock {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(guideDir, page)) // #nosec G304 -- a page of the repository
	if err != nil {
		t.Fatal(err)
	}
	var out []guideBlock
	var open *guideBlock
	between := false // only empty lines since the last block
	for i, l := range strings.Split(string(b), "\n") {
		mark, isMark := strings.CutPrefix(strings.TrimSpace(l), "```")
		switch {
		case isMark && open == nil:
			open = &guideBlock{info: mark, line: i + 1}
		case isMark:
			if open.info == "json" && between && out[len(out)-1].info == "sh" {
				out[len(out)-1].answer = open.text
			}
			out = append(out, *open)
			open, between = nil, true
		case open != nil:
			open.text += l + "\n"
		case strings.TrimSpace(l) != "":
			between = false
		}
	}
	if open != nil {
		t.Fatalf("%s:%d: the block isn't closed", page, open.line)
	}
	return out
}

func values(s string) ([]any, error) {
	dec := json.NewDecoder(strings.NewReader(s))
	var out []any
	for {
		var v any
		if err := dec.Decode(&v); err == io.EOF {
			return out, nil
		} else if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
}

// sameForm reports where an answer lacks something that the page shows.
func sameForm(at string, shown, got any) error {
	switch s := shown.(type) {
	case nil:
		return nil // the page shows that nothing need be there
	case map[string]any:
		g, ok := got.(map[string]any)
		if !ok {
			return fmt.Errorf("%s is %T, not an object", at, got)
		}
		for k, v := range s {
			x, ok := g[k]
			if !ok {
				return fmt.Errorf("%s has no %q", at, k)
			}
			if err := sameForm(at+"."+k, v, x); err != nil {
				return err
			}
		}
	case []any:
		g, ok := got.([]any)
		if !ok || len(s) > 0 && len(g) == 0 {
			return fmt.Errorf("%s is %v, not a list like the page's", at, got)
		}
		if len(s) > 0 {
			return sameForm(at+"[0]", s[0], g[0])
		}
	default:
		if fmt.Sprintf("%T", shown) != fmt.Sprintf("%T", got) {
			return fmt.Errorf("%s is %T (%v), the page shows %v", at, got, got, shown)
		}
	}
	return nil
}

func TestGuideForm(t *testing.T) {
	for _, c := range []struct{ shown, got, want string }{
		{`{"a":1,"b":[{"c":"x"}],"d":null}`, `{"a":2,"b":[{"c":"y","e":1}],"d":"z","f":1}`, ""},
		{`{"a":1}`, `{}`, `has no "a"`},
		{`{"a":1}`, `{"a":"1"}`, `answer.a is string`},
		{`[1]`, `[]`, "not a list like"},
	} {
		s, _ := values(c.shown)
		g, _ := values(c.got)
		if err := sameForm("answer", s[0], g[0]); (err == nil) != (c.want == "") || err != nil && !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s against %s: %v, want %q", c.shown, c.got, err, c.want)
		}
	}
}

// guide runs pages against one server.
type guide struct {
	addr     string
	preamble []string // what every page takes from "Start here", and the token's file
	stdin    string   // what is typed: the token and its account's id
	until    string   // only the blocks before the one with this in it; "" for all
}

func (g *guide) run(t *testing.T, page, typed string) {
	t.Helper()
	dir := t.TempDir()
	var script strings.Builder
	script.WriteString("set -euo pipefail\n")
	for _, p := range g.preamble {
		script.WriteString(p)
	}
	blocks := guideBlocks(t, page)
	ran := map[int]guideBlock{}
	for i, b := range blocks {
		if g.until != "" && strings.Contains(b.text, g.until) {
			break
		}
		if b.info == "sh" {
			fmt.Fprintf(&script, "printf '\\036%d\\n'\n%s", i, b.text)
			ran[i] = b
		}
	}
	file := filepath.Join(dir, "page.sh")
	if err := os.WriteFile(file, []byte(strings.ReplaceAll(script.String(), guideAddress, "http://"+g.addr)), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(itestCtx(t), "bash", file) // #nosec G204 -- the repository's own examples
	cmd.Dir, cmd.Env, cmd.Stdin = dir, []string{"PATH=" + os.Getenv("PATH"), "HOME=" + dir, "TMPDIR=" + dir}, strings.NewReader(g.stdin+typed)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err := cmd.Run()
	last := 0
	for _, part := range strings.Split(out.String(), "\x1e")[1:] {
		n, printed, _ := strings.Cut(part, "\n")
		i, _ := strconv.Atoi(n)
		b := ran[i]
		last = b.line
		if b.answer == "" {
			continue
		}
		shown, e := values(b.answer)
		if e != nil {
			t.Errorf("%s:%d: the answer on the page: %v", page, b.line, e)
			continue
		}
		got, e := values(printed)
		if e != nil || len(got) < len(shown) {
			t.Errorf("%s:%d: %d values and %v, the page shows %d; printed:\n%s", page, b.line, len(got), e, len(shown), printed)
			continue
		}
		for j := range shown {
			if e := sameForm("answer", shown[j], got[j]); e != nil {
				t.Errorf("%s:%d: %v; printed:\n%s", page, b.line, e, printed)
			}
		}
	}
	if err != nil {
		t.Errorf("%s: the block at line %d: %v\n%s\n%s", page, last, err, out.String(), errb.String())
	}
}

// guideFake answers the metrics and log queries of the guide with labels and lines like those on its pages, and those of
// traces from the made-up ones.
func guideFake() *pulsusfake.Fake {
	metrics, logs := "sum by (job) (rate(http_", `{app="checkout"} |= "timeout"`
	at := time.Now().Add(-time.Minute).UnixNano()
	ts := []pulsusfake.Transcript{
		{Name: "guide-metrics", Match: pulsusfake.Match{Method: "POST", Paths: []string{"/api/v1/query_range", "/api/v1/query"}, QueryPrefix: &metrics},
			Response: pulsusfake.Response{Status: 200, Headers: map[string]string{"Content-Type": "application/json"},
				Generate: &pulsusfake.Generate{Fn: "wave", Labels: []map[string]string{{"job": "api"}}}}},
		{Name: "guide-logs", Match: pulsusfake.Match{Method: "GET", Paths: []string{"/api/logs/v1/query_range"}, Query: &logs},
			Response: pulsusfake.Response{Status: 200, Headers: map[string]string{"Content-Type": "application/json"},
				Body: json.RawMessage(fmt.Sprintf(`{"status":"success","data":{"resultType":"streams","encodingFlags":["categorize-labels"],"result":[{"stream":{"app":"checkout","pod":"checkout-1"},`+
					`"values":[["%d","timeout calling payments after 1500ms",{"structuredMetadata":{"detected_level":"error"}}]]}],"stats":{"streams":1,"entries":1,"bytes":40}}}`, at))}},
	}
	body := func(name, method, path, answer string) {
		ts = append(ts, pulsusfake.Transcript{Name: name, Match: pulsusfake.Match{Method: method, Paths: []string{path}},
			Response: pulsusfake.Response{Status: 200, Headers: map[string]string{"Content-Type": "application/json"}, Body: json.RawMessage(answer)}})
	}
	body("guide-cardinality", "GET", "/api/v1/status/tsdb", `{"status":"success","data":{"headStats":{"numSeries":1300},"seriesCountByMetricName":[{"name":"http_requests_total","value":1200},{"name":"up","value":100}]}}`)
	body("guide-values", "GET", "/api/logs/v1/query", `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"pulsus_dash_field":"200"},"value":[1,"2880"]},{"metric":{"pulsus_dash_field":"502"},"value":[1,"720"]}]}}`)
	return pulsusfake.New(append(ts, pulsusfake.Default()...), pulsusfake.Options{Generate: true, Traces: true})
}

// guideLines answers {app="checkout"} before the fake does: a line a second, and in the last 15 minutes four of five failed. It
// also has the places beside it, and guideMetrics.
func guideLines(next http.Handler) http.Handler {
	bad := time.Now().Add(-15 * time.Minute).UnixNano()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.FormValue("query")
		start, _ := strconv.ParseInt(r.FormValue("start"), 10, 64)
		end, _ := strconv.ParseInt(r.FormValue("end"), 10, 64)
		const second = int64(time.Second)
		var got []string
		switch {
		case r.URL.Path == "/api/logs/v1/query_range" && q == `{app="checkout"}`:
			limit, _ := strconv.Atoi(r.FormValue("limit"))
			for t := end / second * second; t > start && len(got) < limit; t -= second {
				line := `{\"status\":200,\"upstream\":\"stock\"}`
				if t > bad && t/second%5 != 0 {
					line = `{\"status\":502,\"upstream\":\"payments\"}`
				}
				got = append(got, fmt.Sprintf(`["%d","%s",{"structuredMetadata":{"detected_level":"info"}}]`, t, line))
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"streams","result":[{"stream":{"app":"checkout"},"values":[%s]}]}}`, strings.Join(got, ","))
		case r.URL.Path == "/api/logs/v1/query_range" && strings.HasPrefix(q, `sum(count_over_time({app="checkout"} [`):
			step, _ := time.ParseDuration(r.FormValue("step"))
			for t := start; t <= end && step > 0; t += int64(step) {
				ms := t / int64(time.Millisecond)
				got = append(got, fmt.Sprintf(`[%d.%03d,"%d"]`, ms/1000, ms%1000, t/second-(t-int64(step))/second))
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"matrix","result":[{"metric":{},"values":[%s]}]}}`, strings.Join(got, ",")) // #nosec G705 -- numbers, for a test
		case r.URL.Path == "/api/logs/v1/label/app/values":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"status":"success","data":["cart","checkout","gateway"]}`)
		case strings.HasPrefix(q, "sum by (app, level, detected_level) ("): // gateway has too many streams to be counted
			w.Header().Set("Content-Type", "application/json")
			if strings.Contains(q, "gateway") {
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = io.WriteString(w, `{"status":"error","errorType":"too_broad","error":"query too broad: resolved 100001 streams"}`)
				return
			}
			if !strings.Contains(q, "checkout") {
				_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[]}}`)
				return
			}
			_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"app":"checkout","detected_level":"info"},"value":[1,"3528"]},{"metric":{"app":"checkout","detected_level":"error"},"value":[1,"72"]}]}}`)
		case r.URL.Path == "/api/v1/query_range" && strings.HasPrefix(q, "label_replace(sum(rate("): // a small chart
			at, _ := strconv.ParseInt(r.FormValue("start"), 10, 64)
			to, _ := strconv.ParseInt(r.FormValue("end"), 10, 64)
			step, _ := strconv.ParseInt(r.FormValue("step"), 10, 64)
			for ; at <= to && step > 0; at += step {
				got = append(got, fmt.Sprintf(`[%d,"41.5"]`, at))
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"matrix","result":[{"metric":{"pulsus_dash_preview":"0"},"values":[%s]}]}}`, strings.Join(got, ",")) // #nosec G705 -- numbers, for a test
		case r.URL.Path == "/api/v1/series" && strings.Contains(r.FormValue("match[]"), "app_build_info"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"status":"success","data":[{"job":"api","pod":"api-0","instance":"b","version":"1.4","image":"i4"},{"job":"checkout","pod":"checkout-1","instance":"b","version":"1.5","image":"i5"},`+
				`{"job":"db","pod":"db-0","instance":"b","version":"1.5","image":"i5"},{"job":"db","pod":"db-0","instance":"b","version":"1.5","image":"i6"}]}`)
		case r.URL.Path == "/api/logs/v1/labels":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"status":"success","data":["service","trace_id"]}`)
		case strings.HasPrefix(q, `topk(500, sum by (detected_level) (count_over_time({service="cart"}`):
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"detected_level":"info"},"value":[1,"48210"]},{"metric":{"detected_level":"error"},"value":[1,"312"]}]}}`)
		case r.URL.Path == "/api/logs/v1/detected_labels" || r.URL.Path == "/api/logs/v1/label/service/values" || strings.Contains(q, "service") && strings.HasPrefix(r.URL.Path, "/api/logs/v1/"):
			guideServices(w, r, q)
		case guideMetrics[r.URL.Path] != "":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"status":"success","data":`+guideMetrics[r.URL.Path]+`}`)
		default:
			next.ServeHTTP(w, r)
		}
	})
}

var guideService = regexp.MustCompile(`service(=~|!~|!=|=)"((?:[^"\\]|\\.)*)"`)

// guideServices answers for the lines of everything: each has a service, and edge has too many streams to be read with the others.
func guideServices(w http.ResponseWriter, r *http.Request, q string) {
	w.Header().Set("Content-Type", "application/json")
	size := map[string]int{}
	for service, n := range map[string]int{"api": 350, "checkout": 250, "edge": 400} {
		fits := true
		for _, m := range guideService.FindAllStringSubmatch(q, -1) {
			is := m[2] == service
			if strings.HasSuffix(m[1], "~") {
				is = regexp.MustCompile("^(?:" + m[2] + ")$").MatchString(service)
			}
			fits = fits && is != (m[1][0] == '!')
		}
		if fits {
			size[service] = n
		}
	}
	names := slices.Sorted(maps.Keys(size))
	answer, sum := []string{}, 0
	for _, service := range names {
		sum += size[service]
		answer = append(answer, fmt.Sprintf(`{"metric":{"service":%q},"value":[1,"%d"]}`, service, size[service]))
	}
	switch {
	case r.URL.Path == "/api/logs/v1/detected_labels":
		_, _ = io.WriteString(w, `{"detectedLabels":[{"label":"service","cardinality":69}]}`)
	case strings.HasSuffix(r.URL.Path, "/values"):
		b, _ := json.Marshal(names)
		_, _ = fmt.Fprintf(w, `{"status":"success","data":%s}`, b)
	case size["edge"] > 0 && len(size) > 1:
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = io.WriteString(w, `{"status":"error","errorType":"too_broad","error":"query too broad: resolved 100001 streams"}`)
	case r.URL.Path == "/api/logs/v1/volume":
		if r.FormValue("aggregateBy") == "labels" && sum > 0 {
			answer = append(answer, fmt.Sprintf(`{"metric":{"service":""},"value":[1,"%d"]}`, sum))
		}
		_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"vector","result":[%s]}}`, strings.Join(answer, ","))
	default:
		_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"streams","result":[]}}`)
	}
}

// guideMetrics are the metrics, labels and values of the guide, whatever the matchers.
var guideMetrics = map[string]string{
	"/api/v1/label/__name__/values": `["http_requests_total","up"]`,
	"/api/v1/labels":                `["__name__","job","pod"]`,
	"/api/v1/label/job/values":      `["api","checkout","db"]`,
	"/api/v1/label/pod/values":      `["api-0","checkout-1"]`,
	"/api/v1/series":                `[{"__name__":"http_requests_total","job":"api","pod":"api-0","instance":"a"},{"job":"checkout","pod":"checkout-1","instance":"a"},{"job":"checkout","pod":"checkout-2","instance":"a"}]`,
	"/api/v1/metadata":              `{"http_requests_total":[{"type":"counter","help":"Requests served","unit":""}]}`,
}

func TestAPIGuide(t *testing.T) {
	for _, tool := range []string{"bash", "curl", "jq", "uuidgen"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Fatalf("the examples of docs/api need %s: %v", tool, err)
		}
	}
	files, err := filepath.Glob(filepath.Join(guideDir, "*.md"))
	if err != nil || len(files) == 0 {
		t.Fatal("no pages", err)
	}
	var pages []string
	for _, f := range files {
		page := filepath.Base(f)
		pages = append(pages, page)
		for _, b := range guideBlocks(t, page) {
			if b.info == "sh" || b.info == "sh hand" {
				c := exec.CommandContext(itestCtx(t), "bash", "-n")
				c.Stdin = strings.NewReader(b.text)
				if out, err := c.CombinedOutput(); err != nil {
					t.Errorf("%s:%d: %v %s", page, b.line, err, out)
				}
			}
		}
	}
	// The blocks that other pages build on, by what is in them.
	block := func(page, part string) string {
		for _, b := range guideBlocks(t, page) {
			if b.info == "sh" && strings.Contains(b.text, part) {
				return b.text
			}
		}
		t.Fatalf("%s has no sh block with %q", page, part)
		return ""
	}
	common := []string{block("start-here.md", "api() {"), block("start-here.md", "HOUR_AGO=")}
	const cookies = "JAR=$(mktemp)" // from this block on access.md is about signing in with a password
	token := block("access.md", "read -rsp 'Token: '")

	fake := httptest.NewServer(guideLines(guideFake()))
	defer fake.Close()
	hook := notifytest.NewReceiver(t)
	db := storetest.NewDB(t, storetest.Clusters(t)[0]) // one version of PostgreSQL will do: this is about the pages
	kek, _ := kekFile(t, t.TempDir(), "kek")
	seed := "datasource:\n  url: " + fake.URL + "\nserver:\n  trusted_proxies: []\nkek:\n  provider: file\n  key_ref: file:" + kek + "\n"
	cfg, env := dbConfig(t, db, seed)
	if r := migrateCLI(t, cfg, env); r.code != 0 {
		t.Fatalf("migrate: %d %s", r.code, r.stderr)
	}
	org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
	cfg, env = dbConfig(t, db, seed+"egress:\n  allow_http: true\n  exceptions: [{org: "+org+", cidr: 127.0.0.0/8}]\n")
	p := &pipelineEnv{db: db, org: org, cfg: cfg, env: append(env, deliveryOn), rc: hook}
	s := p.serve(t, firing())

	// alert makes a rule and waits until it fires and has an incident; it returns what deletes the rule.
	addToken := func() string { // the token, the id of its account, as they are typed
		t.Helper()
		if r := cli(t, cfg, env, nil, "", "service-accounts", "add", "--name", "guide", "--role", "admin"); r.code != 0 {
			t.Fatal(r.stderr)
		}
		k, _ := tokenAdd(t, cfg, env, "--service-account", "guide", "--name", "the pages", "--role", "admin")
		return k + "\n" + storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM service_accounts") + "\n"
	}
	waitUntil(t, 20*time.Second, "the heartbeat", func() bool { return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM members") == 1 })
	program := addToken()
	alert := func(cookie string) func() {
		t.Helper()
		code, h, b := do(t, s, "POST", "/api/dash/v1/alerting/rules", []byte(`{"spec":{"title":"Checkout errors","ownerTeam":"shop","kind":"threshold",
			"queries":[{"ref":"A","lang":"promql","text":"up"}],"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},
			"interval":"30s","for":"0","severity":"SEV2"}}`), "Cookie", cookie)
		if code != 201 {
			t.Fatalf("the rule: %d %s", code, b)
		}
		waitUntil(t, 90*time.Second, "an alert with an incident", func() bool {
			_, _, b := do(t, s, "GET", "/api/dash/v1/alerting/incidents", nil, "Cookie", cookie)
			return regexp.MustCompile(`"activeAlertCount":1`).Match(b)
		})
		return func() {
			// The guide's examples have paused and resumed it since, so its ETag is another.
			path := h.Get("Location")
			_, now, _ := do(t, s, "GET", path, nil, "Cookie", cookie)
			if code, _, b := do(t, s, "DELETE", path, nil, "Cookie", cookie, "If-Match", now.Get("ETag")); code != 204 {
				t.Errorf("delete the rule: %d %s", code, b)
			}
		}
	}
	typed := map[string]string{"contact-points.md": hook.URL + "/hook\n"}

	remove := alert("")
	with := append(common[:len(common):len(common)], token)
	run := func(state string, until string, after string) {
		for _, page := range pages {
			t.Run(state+"/"+page, func(t *testing.T) {
				if page == "access.md" { // writes the file itself
					(&guide{addr: s.addr, preamble: common, stdin: program, until: until}).run(t, page, after)
					return
				}
				(&guide{addr: s.addr, preamble: with, stdin: program}).run(t, page, typed[page])
			})
		}
	}
	run("off", cookies, "")
	t.Run("off, without a token", func(t *testing.T) { (&guide{addr: s.addr, preamble: common}).run(t, "start-here.md", "") })
	remove()

	addPerson(t, cfg, env, adaMail, "admin")
	if r := cli(t, cfg, env, nil, "", "sign-in", "on", "--yes"); r.code != 0 {
		t.Fatalf("sign-in on: %d %s %s", r.code, r.stdout, r.stderr)
	}
	waitUntil(t, 5*time.Second, "sign-in", func() bool { code, _, _ := do(t, s, "GET", "/api/dash/v1/version", nil); return code == 401 })
	alert(signInAt(t, s.addr, adaMail))
	run("on", "", adaMail+"\n"+benPass+"\n"+benPass+"\n"+benPass+"\n") // to sign in, and for two tokens
	if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM board_versions WHERE author_kind <> 'service_account' OR source = 'ui'"); n != 0 {
		t.Errorf("%d versions of boards weren't written with the token", n)
	}
	s.stop(t)
}
