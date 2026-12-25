//go:build itest

package notifytest

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// JiraStub is a local stand-in for Jira's REST API v2 (#757), after its published reference: one
// process-wide server whose sites are context paths. A site answers a dead token as Jira Cloud does, which
// treats it as an anonymous caller: an issue is 404, a search and a list of transitions 200 and empty, and
// only /myself is 401. A Data Center site answers every call of a dead token 401.
type JiraStub struct {
	*httptest.Server
	mu    sync.Mutex
	sites map[string]*JiraSite
}

// SiteOptions are a site's: Data Center instead of Cloud; how long search hides a new issue (Lag); the
// fields a create must have beyond the summary (Required) and those that its project does not take
// (Refused); the statuses that its workflow reaches (nil: To Do, In Progress, Done); whether a create with a
// dead token is refused for its project (AnonymousCreate) instead of 401; and Answer, a script: the i-th
// (from 0) request of a method and path, as "/issue/{id}", gets its answer (the zero one: the site's own).
type SiteOptions struct {
	DataCenter      bool
	Lag             time.Duration
	Required        []string
	Refused         []string
	Transitions     []string
	AnonymousCreate bool
	Answer          func(method, path string, i int) JiraAnswer
}

// JiraAnswer is a scripted answer: a status with a Retry-After instead of the site's own, or Drop: the site
// does the work, then closes the connection.
type JiraAnswer struct {
	Status     int
	RetryAfter string
	Drop       bool
}

// JiraIssue is an issue of a site.
type JiraIssue struct {
	ID, Key, Status string
	Fields          map[string]json.RawMessage // as created
	Labels          []string
	Comments        []string
	Created         time.Time
	Deleted         bool
}

// Summary is the issue's summary.
func (i JiraIssue) Summary() string {
	var s string
	_ = json.Unmarshal(i.Fields["summary"], &s)
	return s
}

// Done reports whether the issue's status is one of the done category.
func (i JiraIssue) Done() bool { return jiraDone(i.Status) }

func jiraDone(status string) bool { return status == "Done" || status == "Resolved" }

// JiraRequest is one request that a site received: its path without the API's prefix, and with the issue's
// id as {id} (Path).
type JiraRequest struct {
	At                 time.Time
	Method, Path, Full string
	Body               []byte
	Status             int // 0: the connection was closed
}

// JiraSite is one site: its URL, and the account and token it takes.
type JiraSite struct {
	URL, Email, Token string
	o                 SiteOptions
	id                string
	mu                sync.Mutex
	dead, unscoped    bool
	issues            []*JiraIssue
	reqs              []JiraRequest
	calls             map[string]int
}

var (
	jiraOnce sync.Once
	jiraStub *JiraStub
)

// JiraSites is the process-wide stand-in (started on first use, never closed).
func JiraSites() *JiraStub {
	jiraOnce.Do(func() {
		jiraStub = &JiraStub{sites: map[string]*JiraSite{}}
		jiraStub.Server = httptest.NewServer(http.HandlerFunc(jiraStub.serve))
	})
	return jiraStub
}

// NewSite adds a site.
func (s *JiraStub) NewSite(t testing.TB, o SiteOptions) *JiraSite {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	id := "site" + strconv.Itoa(len(s.sites)+1)
	x := &JiraSite{URL: s.URL + "/" + id, Token: fmt.Sprintf("jira-token-%s-%d", id, time.Now().UnixNano()), o: o, id: id, calls: map[string]int{}}
	if !o.DataCenter {
		x.Email = "alerts@example.test"
	}
	if x.o.Transitions == nil {
		x.o.Transitions = []string{"To Do", "In Progress", "Done"}
	}
	s.sites[id] = x
	return x
}

// Settings are the settings of an integration of the site, with token for its token slot.
func (x *JiraSite) Settings(token any) map[string]any {
	m := map[string]any{"deployment": "cloud", "url": x.URL, "token": token, "project": "OPS", "issueType": "Task", "resolvedStatus": "Done"}
	if x.o.DataCenter {
		m["deployment"] = "datacenter"
	} else {
		m["email"] = x.Email
	}
	return m
}

const jiraAPI = "/rest/api/2"

var (
	jiraIssuePath = regexp.MustCompile(`^/issue/([0-9]+)(/comment|/transitions)?$`)
	jiraJQL       = regexp.MustCompile(`^labels = "([^"]+)" AND statusCategory != Done ORDER BY created DESC$`)
)

func (s *JiraStub) serve(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	id, rest, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
	s.mu.Lock()
	x := s.sites[id]
	s.mu.Unlock()
	path, ok := strings.CutPrefix("/"+rest, jiraAPI)
	if x == nil || !ok {
		http.NotFound(w, r)
		return
	}
	x.serve(w, r, path, raw)
}

func (x *JiraSite) serve(w http.ResponseWriter, r *http.Request, path string, raw []byte) {
	x.mu.Lock()
	defer x.mu.Unlock()
	pattern, issue := path, ""
	if m := jiraIssuePath.FindStringSubmatch(path); m != nil {
		pattern, issue = "/issue/{id}"+m[2], m[1]
	}
	k := r.Method + " " + pattern
	i := x.calls[k]
	x.calls[k]++
	req := JiraRequest{At: time.Now(), Method: r.Method, Path: pattern, Full: r.URL.RequestURI(), Body: raw}
	defer func() { x.reqs = append(x.reqs, req) }()
	var a JiraAnswer
	if x.o.Answer != nil {
		a = x.o.Answer(r.Method, pattern, i)
	}
	if a.Status != 0 {
		if a.RetryAfter != "" {
			w.Header().Set("Retry-After", a.RetryAfter)
		}
		req.Status = a.Status
		w.WriteHeader(a.Status)
		return
	}
	code, body := x.answer(r, pattern, issue, raw)
	if a.Drop {
		panic(http.ErrAbortHandler)
	}
	req.Status = code
	w.Header().Set("Content-Type", "application/json;charset=UTF-8")
	w.WriteHeader(code)
	if body != nil {
		_ = json.NewEncoder(w).Encode(body)
	}
}

func jiraErrors(fields map[string]string) map[string]any {
	return map[string]any{"errorMessages": []string{}, "errors": fields}
}

// signedIn reports whether r carries the site's sign-in and it is alive.
func (x *JiraSite) signedIn(r *http.Request) bool {
	want := "Bearer " + x.Token
	if !x.o.DataCenter {
		want = "Basic " + base64.StdEncoding.EncodeToString([]byte(x.Email+":"+x.Token))
	}
	return !x.dead && r.Header.Get("Authorization") == want
}

// answer is the site's own answer.
func (x *JiraSite) answer(r *http.Request, pattern, issue string, raw []byte) (int, any) {
	in := x.signedIn(r)
	if !in && (x.o.DataCenter || pattern == "/myself") {
		return http.StatusUnauthorized, nil
	}
	find := "/search/jql"
	if x.o.DataCenter {
		find = "/search"
	}
	switch r.Method + " " + pattern {
	case "GET /myself":
		if x.unscoped {
			return http.StatusForbidden, nil
		}
		return http.StatusOK, map[string]any{"self": x.URL + "/rest/api/2/myself", "displayName": "Alerts"}
	case "POST " + find:
		return x.search(in, raw)
	case "POST /issue":
		return x.create(in, raw)
	}
	n := slices.IndexFunc(x.issues, func(i *JiraIssue) bool { return i.ID == issue && !i.Deleted })
	if r.Method+" "+pattern == "GET /issue/{id}/transitions" && !in {
		return http.StatusOK, map[string]any{"transitions": []any{}}
	}
	if !in || n < 0 {
		return http.StatusNotFound, map[string]any{"errorMessages": []string{"Issue does not exist or you do not have permission to see it."}, "errors": map[string]string{}}
	}
	is := x.issues[n]
	switch r.Method + " " + pattern {
	case "GET /issue/{id}":
		return http.StatusOK, x.view(is)
	case "POST /issue/{id}/comment":
		var c struct {
			Body string `json:"body"`
		}
		if json.Unmarshal(raw, &c) != nil || c.Body == "" {
			return http.StatusBadRequest, jiraErrors(map[string]string{"comment": "Comment body can not be empty!"})
		}
		is.Comments = append(is.Comments, c.Body)
		return http.StatusCreated, map[string]any{"id": strconv.Itoa(len(is.Comments))}
	case "GET /issue/{id}/transitions":
		ts := []any{}
		for k, name := range x.o.Transitions {
			ts = append(ts, map[string]any{"id": strconv.Itoa(k + 11), "name": "Move to " + name, "to": map[string]any{"name": name}})
		}
		return http.StatusOK, map[string]any{"transitions": ts}
	case "POST /issue/{id}/transitions":
		var c struct {
			Transition struct {
				ID string `json:"id"`
			} `json:"transition"`
		}
		_ = json.Unmarshal(raw, &c)
		k, err := strconv.Atoi(c.Transition.ID)
		if err != nil || k < 11 || k >= 11+len(x.o.Transitions) {
			return http.StatusBadRequest, nil
		}
		is.Status = x.o.Transitions[k-11]
		return http.StatusNoContent, nil
	}
	return http.StatusMethodNotAllowed, nil
}

// view is an issue as the API shows it.
func (x *JiraSite) view(i *JiraIssue) map[string]any {
	cat := map[string]any{"key": "indeterminate"}
	if i.Done() {
		cat["key"] = "done"
	}
	return map[string]any{"id": i.ID, "key": i.Key, "fields": map[string]any{"labels": i.Labels, "status": map[string]any{"name": i.Status, "statusCategory": cat}}}
}

func (x *JiraSite) search(in bool, raw []byte) (int, any) {
	var q struct {
		JQL string `json:"jql"`
	}
	m := []string(nil)
	if json.Unmarshal(raw, &q) == nil {
		m = jiraJQL.FindStringSubmatch(q.JQL)
	}
	if m == nil {
		return http.StatusBadRequest, map[string]any{"errorMessages": []string{"Error in the JQL Query"}, "errors": map[string]string{}}
	}
	hits := []any{}
	for k := len(x.issues) - 1; in && k >= 0; k-- {
		if i := x.issues[k]; !i.Deleted && !i.Done() && slices.Contains(i.Labels, m[1]) && time.Since(i.Created) >= x.o.Lag {
			hits = append(hits, x.view(i))
		}
	}
	return http.StatusOK, map[string]any{"issues": hits}
}

func (x *JiraSite) create(in bool, raw []byte) (int, any) {
	if !in {
		if x.o.AnonymousCreate {
			return http.StatusBadRequest, jiraErrors(map[string]string{"project": "Specify a valid project ID or key"})
		}
		return http.StatusUnauthorized, nil
	}
	var c struct {
		Fields map[string]json.RawMessage `json:"fields"`
	}
	if json.Unmarshal(raw, &c) != nil {
		return http.StatusBadRequest, nil
	}
	bad := map[string]string{}
	for _, f := range append([]string{"project", "issuetype", "summary"}, x.o.Required...) {
		if _, ok := c.Fields[f]; !ok {
			bad[f] = f + " is required."
		}
	}
	for f := range c.Fields {
		known := slices.Contains([]string{"project", "issuetype", "summary", "description", "labels", "priority"}, f) || slices.Contains(x.o.Required, f)
		if !known || slices.Contains(x.o.Refused, f) {
			bad[f] = "Field '" + f + "' cannot be set. It is not on the appropriate screen, or unknown."
		}
	}
	if len(bad) > 0 {
		return http.StatusBadRequest, jiraErrors(bad)
	}
	i := &JiraIssue{ID: strconv.Itoa(10001 + len(x.issues)), Key: "OPS-" + strconv.Itoa(len(x.issues)+1), Status: "To Do", Fields: c.Fields, Created: time.Now()}
	_ = json.Unmarshal(c.Fields["labels"], &i.Labels)
	x.issues = append(x.issues, i)
	return http.StatusCreated, map[string]any{"id": i.ID, "key": i.Key, "self": x.URL + "/rest/api/2/issue/" + i.ID}
}

// Issues returns copies of the site's issues, in creation order.
func (x *JiraSite) Issues() []JiraIssue {
	x.mu.Lock()
	defer x.mu.Unlock()
	out := make([]JiraIssue, 0, len(x.issues))
	for _, i := range x.issues {
		c := *i
		c.Comments = slices.Clone(i.Comments)
		out = append(out, c)
	}
	return out
}

// Requests returns the requests so far, in arrival order.
func (x *JiraSite) Requests() []JiraRequest {
	x.mu.Lock()
	defer x.mu.Unlock()
	return slices.Clone(x.reqs)
}

// Calls are the requests as "METHOD /path" lines.
func (x *JiraSite) Calls() string {
	var out []string
	for _, r := range x.Requests() {
		out = append(out, r.Method+" "+r.Path)
	}
	return strings.Join(out, "\n")
}

// Count is the number of requests of a method and path.
func (x *JiraSite) Count(method, path string) int {
	x.mu.Lock()
	defer x.mu.Unlock()
	return x.calls[method+" "+path]
}

// Kill ends the token's life, as an expiry does; Renew gives the site another one, which it returns.
func (x *JiraSite) Kill() {
	x.mu.Lock()
	defer x.mu.Unlock()
	x.dead = true
}

// Renew replaces a dead token.
func (x *JiraSite) Renew() string {
	x.mu.Lock()
	defer x.mu.Unlock()
	x.dead, x.Token = false, x.Token+"-new"
	return x.Token
}

// Unscope takes the scope of /myself from the token.
func (x *JiraSite) Unscope() {
	x.mu.Lock()
	defer x.mu.Unlock()
	x.unscoped = true
}

// Edit changes issue n (from 0), as a person does there.
func (x *JiraSite) Edit(n int, fn func(*JiraIssue)) {
	x.mu.Lock()
	defer x.mu.Unlock()
	fn(x.issues[n])
}
