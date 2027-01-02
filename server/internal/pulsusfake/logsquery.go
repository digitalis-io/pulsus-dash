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
	"time"
)

// The LogQL that Logs answers, at GET /api/logs/v1/query, from the lines that it has: the lines of one service, some fields of their JSON, one filter, counted or added up over a time and by labels, and
// nothing else. Anything else is a parse error, so that a test of a query isn't one of this fake.
var logsQuery = regexp.MustCompile(`^sum(?: by \(([a-z_, ]+)\) )?\((count_over_time|sum_over_time)\(\{service_name="([^"]+)"\} \| json ((?:[a-z_]+="[a-z_]+"(?:, )?)+) \| ([a-z_]+)="([^"]*)"(?: \| unwrap ([a-z_]+))? \[(\d+m)\]\)\)( or vector\(0\))?$`)

var logsField = regexp.MustCompile(`([a-z_]+)="([a-z_]+)"`)

// query answers an instant query.
func (l *Logs) query(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	m := logsQuery.FindStringSubmatch(r.FormValue("query"))
	ns, err := strconv.ParseInt(r.FormValue("time"), 10, 64)
	if m == nil || err != nil || (m[2] == "sum_over_time") != (m[7] != "") {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"status":"error","errorType":"bad_data","error":"parse error: the fake doesn't know this query"}`)
		return
	}
	at := time.Unix(0, ns)
	over, _ := time.ParseDuration(m[8])
	sums, found := map[string]float64{}, map[string]map[string]string{}
	for _, line := range l.Lines() {
		var in map[string]any
		if line.Resource["service.name"] != m[3] || line.At.After(at) || !line.At.After(at.Add(-over)) || json.Unmarshal([]byte(line.Body), &in) != nil {
			continue
		}
		labels := map[string]string{}
		for _, f := range logsField.FindAllStringSubmatch(m[4], -1) {
			if v, ok := in[f[2]]; ok {
				labels[f[1]] = fmt.Sprint(v)
			}
		}
		if labels[m[5]] != m[6] {
			continue
		}
		v := 1.0
		if m[7] != "" {
			if v, err = strconv.ParseFloat(labels[m[7]], 64); err != nil {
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
	if len(sums) == 0 && m[9] != "" {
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
