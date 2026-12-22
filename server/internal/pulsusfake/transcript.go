package pulsusfake

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/url"
	"path"
	"slices"
	"strings"
)

// Transcript is one recorded PulsusDB exchange (plan #62 §4.7, A.1).
type Transcript struct {
	Name       string     `json:"name"`
	Provenance Provenance `json:"provenance"`
	Match      Match      `json:"match"`
	Response   Response   `json:"response"`
}

// Provenance says where a transcript came from: captured from a development PulsusDB and
// sanitised (labels, values, timestamps and query ids replaced; no host, URL or tenant kept), or
// synthetic with the reason no capture exists.
type Provenance struct {
	Captured  string `json:"captured,omitempty"`  // YYYY-MM-DD
	PulsusDB  string `json:"pulsusdb,omitempty"`  // version reported by the capture
	Route     string `json:"route,omitempty"`     // the route captured
	Sanitised string `json:"sanitised,omitempty"` // what was replaced
	Synthetic string `json:"synthetic,omitempty"` // reason; exclusive with Captured
}

// Match selects the requests a transcript answers: the method, one of the paths, if set the
// form's query byte for byte, and every Form entry. The form is the request's query string and
// form body together, so a match holds for a GET and its POST fallback alike.
type Match struct {
	Method string   `json:"method"`
	Paths  []string `json:"paths"`
	Query  *string  `json:"query,omitempty"`
	// QueryPrefix (exclusive with Query) matches every query that starts with it (#304: many
	// panels of distinct texts on one generated transcript).
	QueryPrefix *string           `json:"query_prefix,omitempty"`
	Form        map[string]string `json:"form,omitempty"` // each key's first form value must equal
}

// Response is what the fake answers. Body is served byte for byte as it appears in the file;
// BodyText (exclusive with Body) is served byte for byte as the string's value, for text bodies.
// HangAfterBody writes and flushes the body, then holds the response open until the request is
// cancelled: a stream that stalls part-way (plan #68 D2, a decode cancelled after it began).
type Response struct {
	Status        int               `json:"status"`
	Headers       map[string]string `json:"headers"`
	Body          json.RawMessage   `json:"body"`
	DelayMs       int               `json:"delay_ms"`
	Hang          bool              `json:"hang"`
	HangAfterBody bool              `json:"hang_after_body,omitempty"`
	BodyText      *string           `json:"body_text,omitempty"`
	// Generate (exclusive with Body and BodyText) answers a query_range on the request's own
	// grid from a function of time only, so buckets fetched apart equal one request (#304 §A.4);
	// an instant query (/api/v1/query) gets the vector at its time (#450).
	Generate *Generate `json:"generate,omitempty"`
}

// Generate is a synthetic matrix (#304 §A.4): Series series (or one per Labels entry), series i
// at t_s valued 1 + i + ((t_s / 60) mod 60) / 10 (Fn "wave"), or the same error ratio for every
// series (Fn "ratio": two bursts every 6 hours, `burnRatio`, #684), or the rollup level PulsusDB
// would answer a request of that length from (Fn "level": `rollupLevel`, #811; an instant query's
// is 0), plus Spike.Value at t_s = Spike.AtS.
type Generate struct {
	Series int                 `json:"series,omitempty"`
	Fn     string              `json:"fn"`
	Labels []map[string]string `json:"labels,omitempty"`
	Spike  *Spike              `json:"spike,omitempty"`
	// Rollups (fn "level" only): [from seconds, level seconds], ascending.
	Rollups [][2]int64 `json:"rollups,omitempty"`
}

// Spike adds Value to every series at one time.
type Spike struct {
	AtS   int64   `json:"at_s"`
	Value float64 `json:"value"`
}

//go:embed testdata/*.json
var embedded embed.FS

// Load reads every *.json transcript of fsys, sorted by file name. A file that is not one
// transcript, a duplicate name or a missing (or double) provenance is an error.
func Load(fsys fs.FS) ([]Transcript, error) {
	names, err := fs.Glob(fsys, "*.json")
	if err != nil {
		return nil, fmt.Errorf("pulsusfake: %w", err)
	}
	slices.Sort(names)
	seen := map[string]bool{}
	out := make([]Transcript, 0, len(names))
	for _, n := range names {
		b, err := fs.ReadFile(fsys, n)
		if err != nil {
			return nil, fmt.Errorf("pulsusfake: %s: %w", n, err)
		}
		var t Transcript
		dec := json.NewDecoder(strings.NewReader(string(b)))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&t); err != nil {
			return nil, fmt.Errorf("pulsusfake: %s: %w", n, err)
		}
		p := t.Provenance
		switch {
		case t.Name == "":
			return nil, fmt.Errorf("pulsusfake: %s: no name", n)
		case seen[t.Name]:
			return nil, fmt.Errorf("pulsusfake: %s: duplicate name %q", n, t.Name)
		case (p.Captured == "") == (p.Synthetic == ""):
			return nil, fmt.Errorf("pulsusfake: %s: provenance must be either captured or synthetic", n)
		case t.Match.Method == "" || len(t.Match.Paths) == 0:
			return nil, fmt.Errorf("pulsusfake: %s: match needs a method and paths", n)
		case t.Response.BodyText != nil && len(t.Response.Body) > 0:
			return nil, fmt.Errorf("pulsusfake: %s: response sets both body and body_text", n)
		case t.Match.Query != nil && t.Match.QueryPrefix != nil:
			return nil, fmt.Errorf("pulsusfake: %s: match sets both query and query_prefix", n)
		case t.Response.Generate != nil && (t.Response.BodyText != nil || len(t.Response.Body) > 0):
			return nil, fmt.Errorf("pulsusfake: %s: response sets generate with a body", n)
		case t.Response.Generate != nil && !slices.Contains([]string{"wave", "ratio", "level"}, t.Response.Generate.Fn):
			return nil, fmt.Errorf("pulsusfake: %s: generate fn must be wave, ratio or level", n)
		case t.Response.Generate != nil && (t.Response.Generate.Fn == "level") != (len(t.Response.Generate.Rollups) > 0):
			return nil, fmt.Errorf("pulsusfake: %s: generate fn level needs rollups, and no other fn has them", n)
		}
		seen[t.Name] = true
		out = append(out, t)
	}
	return out, nil
}

// Default returns the embedded transcripts (testdata/*.json).
func Default() []Transcript {
	sub, err := fs.Sub(embedded, "testdata")
	if err != nil {
		panic(err) // the embedded tree is fixed at build time
	}
	ts, err := Load(sub)
	if err != nil {
		panic(err) // the embedded transcripts are checked by unit:fake-transcripts
	}
	return ts
}

func (t Transcript) matches(method, p string, form url.Values) bool {
	if t.Match.Method != method || !slices.Contains(t.Match.Paths, path.Clean(p)) {
		return false
	}
	for k, v := range t.Match.Form {
		if vs, ok := form[k]; !ok || vs[0] != v {
			return false
		}
	}
	query, hasQuery := form["query"]
	if t.Match.QueryPrefix != nil {
		return hasQuery && strings.HasPrefix(query[0], *t.Match.QueryPrefix)
	}
	if t.Match.Query == nil {
		return true
	}
	return hasQuery && *t.Match.Query == query[0]
}
