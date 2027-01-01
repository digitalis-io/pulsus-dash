package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
)

// The flip and bench flags (#591 §3.1) fill the fake's options; a bad value exits 2.
func TestFlipFlags(t *testing.T) {
	c, code := parseArgs([]string{"--flip-series", "25", "--flip-period", "100", "--flip-interval", "60s", "--generate-delay", "50ms",
		"--max-records", "1000"}, io.Discard)
	want := pulsusfake.Options{Generate: true, Traces: true, MaxRecords: 1000, GenerateDelay: 50 * time.Millisecond,
		Flip: &pulsusfake.Flip{Series: 25, Period: 100, IntervalS: 60}}
	if code != 0 || !reflect.DeepEqual(c.opts, want) {
		t.Errorf("bench flags: code %d, options %+v (flip %+v), want %+v (flip %+v)", code, c.opts, c.opts.Flip, want, want.Flip)
	}
	// The defaults: no flip, no delay, every record kept; --control still keeps 1,000.
	c, code = parseArgs(nil, io.Discard)
	if code != 0 || c.opts.Flip != nil || c.opts.GenerateDelay != 0 || c.opts.MaxRecords != 0 {
		t.Errorf("defaults: code %d, options %+v", code, c.opts)
	}
	c, code = parseArgs([]string{"--flip-series", "3"}, io.Discard)
	if code != 0 || !reflect.DeepEqual(c.opts.Flip, &pulsusfake.Flip{Series: 3, Period: 100, IntervalS: 60}) {
		t.Errorf("flip defaults: code %d, flip %+v, want period 100 and interval 60 s", code, c.opts.Flip)
	}
	if c, code = parseArgs([]string{"--control"}, io.Discard); code != 0 || c.opts.MaxRecords != controlRecords {
		t.Errorf("--control: code %d, max records %d, want %d", code, c.opts.MaxRecords, controlRecords)
	}
	// An explicit --max-records wins over --control's 1,000, 0 (keep all) included.
	if c, code = parseArgs([]string{"--control", "--max-records", "5"}, io.Discard); code != 0 || c.opts.MaxRecords != 5 {
		t.Errorf("--control --max-records 5: code %d, max records %d, want 5", code, c.opts.MaxRecords)
	}
	if c, code = parseArgs([]string{"--control", "--max-records=0"}, io.Discard); code != 0 || c.opts.MaxRecords != 0 {
		t.Errorf("--control --max-records=0: code %d, max records %d, want 0 (keep all)", code, c.opts.MaxRecords)
	}
	for _, bad := range [][]string{
		{"--flip-series", "3", "--flip-period", "3"},
		{"--flip-series", "3", "--flip-period", "0"},
		{"--flip-series", "-1"},
		{"--generate-delay", "-1ms"},
		{"--max-records", "-1"},
		{"--flip-series", "3", "--flip-interval", "-60s"},
		{"--lists", "huge"},
		{"--lists", "small", "--lists-slower", "0"},
	} {
		if _, code := parseArgs(bad, io.Discard); code != 2 {
			t.Errorf("%v: exit %d, want 2", bad, code)
		}
	}
	// --max-records 5 keeps the newest 5.
	c, code = parseArgs([]string{"--max-records", "5"}, io.Discard)
	if code != 0 || c.opts.MaxRecords != 5 {
		t.Fatalf("--max-records 5: code %d, max records %d", code, c.opts.MaxRecords)
	}
	f := pulsusfake.New(nil, c.opts)
	for range 6 {
		f.Serve(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/query", strings.NewReader("")))
	}
	if n := len(f.Requests()); n != 5 {
		t.Errorf("--max-records 5 kept %d records, want 5", n)
	}
}

// --lists answers the lists from a made-up source, behind the transcripts, and leaves the rest to the generator.
func TestLists(t *testing.T) {
	c, code := parseArgs([]string{"--lists", "small", "--lists-slower", "0.001"}, io.Discard)
	if code != 0 {
		t.Fatal(code)
	}
	f := pulsusfake.New(nil, c.opts)
	for path, want := range map[string]string{
		"/api/v1/label/env/values":                      `["a","b","c"]`,
		"/api/v1/status/tsdb?limit=1":                   `"numSeries":42`,
		"/api/v1/query?time=60&query=up":                `"fake":"generated"`,
		"/api/traces/v1/tag/resource.cloud.zone/values": `"tagValues":`,
	} {
		w := httptest.NewRecorder()
		if r := f.Serve(w, httptest.NewRequest(http.MethodGet, path, nil)); w.Code != 200 || !strings.Contains(w.Body.String(), want) || !r.Completed || r.Transcript != "generated" {
			t.Errorf("%s: %d %.200s", path, w.Code, w.Body)
		}
	}
}
