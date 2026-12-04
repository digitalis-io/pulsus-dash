//go:build itest

package history_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestETag (#576 §4.5): a fixed-window history page read twice has one weak ETag although its
// cursor text differs (a fresh nonce); If-None-Match with it, or *, is 304. Each visible change
// alone (a new row, a rule rename, an advancing lastEvalAt, a policy change) answers 200 with a
// new tag.
func TestETag(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("etag"))
			for i := range 3 {
				e.insertTransitions(t, transitionRow{rule: id, hash: lh(1), at: base.Add(-time.Duration(i+1) * time.Hour), from: "normal", to: "firing",
					labels: map[string]string{"job": "a"}})
			}
			path := rulesRoute + "/" + uid + "/history?limit=2&from=" + ms(base.Add(-12*time.Hour)) + "&to=" + ms(base)
			first := get(t, e.h, path)
			tag := first.header.Get("ETag")
			if first.status != http.StatusOK || len(tag) < 5 || tag[:3] != `W/"` || first.next() == "" {
				t.Fatalf("first: %d ETag %q next %q", first.status, tag, first.next())
			}
			again := get(t, e.h, path)
			if again.header.Get("ETag") != tag || again.next() == first.next() {
				t.Errorf("repeat: ETag %q (want %q), cursor equal to the first %v", again.header.Get("ETag"), tag, again.next() == first.next())
			}
			if r := get(t, e.h, path, "If-None-Match", tag); r.status != http.StatusNotModified || r.header.Get("ETag") != tag || len(r.raw) != 0 {
				t.Errorf("If-None-Match: %d %q %s, want 304 with the tag and no body", r.status, r.header.Get("ETag"), r.raw)
			}
			if r := get(t, e.h, path, "If-None-Match", "*"); r.status != http.StatusNotModified {
				t.Errorf("If-None-Match *: %d, want 304", r.status)
			}
			if r := get(t, e.h, path, "If-None-Match", `W/"0000000000000000", `+tag); r.status != http.StatusNotModified {
				t.Errorf("If-None-Match list: %d, want 304", r.status)
			}
			changes := []struct {
				name string
				do   func()
			}{
				{"a row", func() {
					e.insertTransitions(t, transitionRow{rule: id, hash: lh(1), at: base.Add(-30 * time.Minute), from: "firing", to: "resolved",
						labels: map[string]string{"job": "a"}})
				}},
				{"a rename", func() {
					storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET title = 'etag renamed' WHERE id = $1", id)
				}},
				{"lastEvalAt", func() {
					storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET last_eval_at = $2, last_eval_status = 'ok' WHERE id = $1", id, base)
				}},
				{"a policy", func() { e.setPolicy(t, e.tdb.SuperURL, protect("job")) }},
			}
			for _, ch := range changes {
				ch.do()
				r := get(t, e.h, path, "If-None-Match", tag)
				if r.status != http.StatusOK || r.header.Get("ETag") == tag {
					t.Errorf("after %s: %d ETag %q, want 200 with a new tag", ch.name, r.status, r.header.Get("ETag"))
				}
				tag = r.header.Get("ETag")
			}
		})
	}
}
