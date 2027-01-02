package gateway

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/fakeharness"
)

// itest:top (T07-043): an answer is cut to its highest series, the text as it is written.
func TestTopRoute(t *testing.T) {
	fake, url := fakeharness.Start(t)
	h, _ := queryGateway(t, url, pulsusdb.Options{})
	topOf := func(body []byte) string {
		var b struct {
			Planned struct {
				Top json.RawMessage `json:"top"`
			} `json:"planned"`
		}
		if err := json.Unmarshal(body, &b); err != nil {
			t.Fatal(err)
		}
		return string(b.Planned.Top)
	}
	rec := postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":10,"by":"mean"}`))
	if got := pods(rankedOf(t, "mean", rec)); rec.Code != 200 || !slices.Equal(got, podRange(1, 10)) {
		t.Errorf("mean: %d %v, want p01-p10", rec.Code, got)
	}
	total := len(pods(rankedOf(t, "all", postJSON(h, rangePath, rankBody("pods_cpu", podsWindow)))))
	if got, want := topOf(rec.Body.Bytes()), `{"k":10,"by":"mean","series":`+leftPad(total)+`}`; got != want {
		t.Errorf("planned.top %s, want %s", got, want)
	}
	if q := lastQueries(fake, 0); q[0] != "pods_cpu" {
		t.Errorf("upstream %q", q)
	}
	rec = postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":1000,"by":"mean"}`))
	if got := topOf(rec.Body.Bytes()); got != "" || len(pods(rankedOf(t, "whole", rec))) != total {
		t.Errorf("a whole answer says %s", got)
	}
	wantError(t, "k", postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":0,"by":"mean"}`)), 400, "invalid", "/top/k", "field.range")
	wantError(t, "keep", postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":1,"by":"mean","keep":["x"]}`)), 400, "invalid", "/top/keep/0", "field.range")
}
