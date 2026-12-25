package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"time"
)

// jiraRoute is a Jira site that a --control fake plays (#757): its project requires a field, and it keeps
// nothing. /__fake/jira/{field}/{id}/rest/api/2/….
var jiraRoute = regexp.MustCompile(`^/__fake/jira/([A-Za-z0-9_]{1,64})/[^/]+/rest/api/2(/myself|/issue|/issue/10001(?:/comment|/transitions)?)$`)

// serveJira answers a request to a Jira site; false when the path is not one's. A create is listed as a hook's
// request is.
func (h *hooks) serveJira(w http.ResponseWriter, r *http.Request) bool {
	m := jiraRoute.FindStringSubmatch(r.URL.Path)
	if m == nil {
		return false
	}
	status, answer := http.StatusNotFound, any(nil)
	switch r.Method + " " + m[2] {
	case "GET /myself":
		status, answer = http.StatusOK, map[string]string{"accountId": "e2e"}
	case "POST /issue":
		body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		h.add(requestSummary{Method: r.Method, Path: r.URL.Path, State: "completed", ReceivedAtMs: time.Now().UnixMilli(), Test: bytes.Contains(body, []byte("[TEST]"))})
		var c struct {
			Fields map[string]json.RawMessage `json:"fields"`
		}
		_ = json.Unmarshal(body, &c)
		status, answer = http.StatusCreated, map[string]string{"id": "10001", "key": "OPS-1"}
		if _, ok := c.Fields[m[1]]; !ok {
			status, answer = http.StatusBadRequest, map[string]any{"errors": map[string]string{m[1]: "It is required."}}
		}
	case "GET /issue/10001":
		status, answer = http.StatusOK, map[string]any{"id": "10001", "key": "OPS-1",
			"fields": map[string]any{"status": map[string]any{"name": "To Do", "statusCategory": map[string]string{"key": "new"}}}}
	case "POST /issue/10001/comment":
		status, answer = http.StatusCreated, map[string]string{"id": "1"}
	case "GET /issue/10001/transitions":
		status, answer = http.StatusOK, map[string]any{"transitions": []any{map[string]any{"id": "31", "to": map[string]string{"name": "Done"}}}}
	case "POST /issue/10001/transitions":
		status = http.StatusNoContent
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if answer != nil {
		_ = json.NewEncoder(w).Encode(answer)
	}
	return true
}
