package pulsusfake

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Logs has log lines, and answers a few queries of them, at GET /api/logs/v1/query: the lines of one service, some fields of their JSON, filters by them, counted or added up over a time and by labels, and
// nothing else. Anything else is a parse error, so that a test of a query isn't one of this fake.
type Logs struct {
	mu    sync.Mutex
	lines []LogLine
}

// LogLine is a line of a service, with the time that the source has for it.
type LogLine struct {
	At            time.Time
	Service, Body string
}

// Add takes a line.
func (l *Logs) Add(line LogLine) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, line)
}

var logsQuery = regexp.MustCompile(`^sum(?: by \(([a-z_, ]+)\) )?\((count_over_time|sum_over_time)\(\{service_name="([^"]+)"\} \| json ((?:[a-z_]+="[a-z_]+"(?:, )?)+)((?: \| [a-z_]+="[^"]*")+)(?: \| unwrap ([a-z_]+))? \[(\d+m)\]\)\)( or vector\(0\))?$`)

var logsField = regexp.MustCompile(`([a-z_]+)="([^"]*)"`)

// ServeHTTP answers an instant query.
func (l *Logs) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || r.URL.Path != "/api/logs/v1/query" {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	m := logsQuery.FindStringSubmatch(r.FormValue("query"))
	ns, err := strconv.ParseInt(r.FormValue("time"), 10, 64)
	if m == nil || err != nil || (m[2] == "sum_over_time") != (m[6] != "") {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"status":"error","errorType":"bad_data","error":"parse error: the fake doesn't know this query"}`)
		return
	}
	at := time.Unix(0, ns)
	over, _ := time.ParseDuration(m[7])
	l.mu.Lock()
	lines := slices.Clone(l.lines)
	l.mu.Unlock()
	sums, found := map[string]float64{}, map[string]map[string]string{}
	for _, line := range lines {
		var in map[string]any
		if line.Service != m[3] || line.At.After(at) || !line.At.After(at.Add(-over)) || json.Unmarshal([]byte(line.Body), &in) != nil {
			continue
		}
		labels := map[string]string{}
		for _, f := range logsField.FindAllStringSubmatch(m[4], -1) {
			if v, ok := in[f[2]]; ok {
				labels[f[1]] = fmt.Sprint(v)
			}
		}
		if slices.ContainsFunc(logsField.FindAllStringSubmatch(m[5], -1), func(f []string) bool { return labels[f[1]] != f[2] }) {
			continue
		}
		v := 1.0
		if m[6] != "" {
			if v, err = strconv.ParseFloat(labels[m[6]], 64); err != nil {
				continue
			}
		}
		by := map[string]string{}
		for _, k := range strings.Split(m[1], ", ") {
			if labels[k] != "" {
				by[k] = labels[k]
			}
		}
		key := fmt.Sprint(by) // in the order of its keys
		sums[key] += v
		found[key] = by
	}
	if len(sums) == 0 && m[8] != "" {
		sums["0"], found["0"] = 0, map[string]string{}
	}
	type one struct {
		Metric map[string]string `json:"metric"`
		Value  [2]any            `json:"value"`
	}
	result := []one{}
	for k, v := range sums {
		result = append(result, one{found[k], [2]any{float64(at.UnixMilli()) / 1000, strconv.FormatFloat(v, 'g', -1, 64)}})
	}
	slices.SortFunc(result, func(a, b one) int { return strings.Compare(fmt.Sprint(a.Metric), fmt.Sprint(b.Metric)) })
	_ = json.NewEncoder(w).Encode(map[string]any{"status": "success", "data": map[string]any{"resultType": "vector", "result": result}})
}
