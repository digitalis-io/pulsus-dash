// Command pulsus-fake serves the PulsusDB transcripts of internal/pulsusfake for the dev stack
// (plan #62 §4.7): pulsus-fake [--listen ADDR] [--transcripts DIR] [--generate=true|false]
// [--traces=true|false] [--lists small|large|skewed [--lists-slower N]] [--control] [--flip-series N --flip-period P --flip-interval D] [--generate-delay D]
// [--max-records N]. --control serves GET /__fake/requests, POST /__fake/reset and the receivers
// POST /__fake/hook/{status}/{id} (#763) and a Jira site under /__fake/jira/{field}/{id} (#757) for the e2e rig and keeps the newest 1 000 records (plan
// #63 §3.6). The flip flags and the delay are
// bench:leader-capacity's workload (#591).
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/listgen"
)

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	c, code := parseArgs(args, os.Stderr)
	if code != 0 {
		return code
	}
	ts := pulsusfake.Default()
	if c.dir != "" {
		var err error
		if ts, err = pulsusfake.Load(os.DirFS(c.dir)); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 2
		}
	}
	f := pulsusfake.New(ts, c.opts)
	h := newHandler(f, c.control, os.Stdout)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var lc net.ListenConfig
	ln, err := lc.Listen(ctx, "tcp", c.listen)
	if err != nil {
		fmt.Fprintln(os.Stderr, "pulsus-fake: listen:", err)
		return 1
	}
	srv := &http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ln) }()
	fmt.Fprintf(os.Stderr, "pulsus-fake: listening on %s with %d transcripts\n", ln.Addr(), len(ts))
	select {
	case <-ctx.Done():
	case err := <-done:
		fmt.Fprintln(os.Stderr, "pulsus-fake:", err)
		return 1
	}
	sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := srv.Shutdown(sctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintln(os.Stderr, "pulsus-fake: shutdown:", err)
		return 1
	}
	return 0
}

// cmdConfig is the parsed command line.
type cmdConfig struct {
	listen, dir string
	control     bool
	opts        pulsusfake.Options
}

var worlds = map[string]func() *listgen.World{"small": listgen.Small, "large": listgen.Large, "skewed": listgen.Skewed}

// parseArgs parses the flags; a refused command line returns exit code 2 (its message on stderr).
func parseArgs(args []string, stderr io.Writer) (cmdConfig, int) {
	fs := flag.NewFlagSet("pulsus-fake", flag.ContinueOnError)
	fs.SetOutput(stderr)
	listen := fs.String("listen", "localhost:9091", "address to listen on")
	dir := fs.String("transcripts", "", "directory of *.json transcripts (default: the embedded set)")
	generate := fs.Bool("generate", true, "answer unmatched range and instant queries with a generated series")
	traces := fs.Bool("traces", true, "answer the routes of traces with made-up ones")
	lists := fs.String("lists", "", "answer the lists of metrics, labels and values from a made-up source: small, large or skewed")
	slower := fs.Float64("lists-slower", 1, "make each read of --lists take so many times longer")
	control := fs.Bool("control", false, "serve /__fake/requests and /__fake/reset; keep records")
	clip := fs.Bool("clip-grid", false, "answer a range transcript's matrix with only its samples on the request's grid")
	flipSeries := fs.Int("flip-series", 0, "answer instant queries with this many flip series (0: off)")
	flipPeriod := fs.Int("flip-period", 100, "the flip period in ticks (even, ≥ 2): each series changes value every period/2 ticks")
	flipInterval := fs.Duration("flip-interval", 60*time.Second, "the flip tick (whole seconds)")
	delay := fs.Duration("generate-delay", 0, "wait this long before every generated answer")
	maxRecords := fs.Int("max-records", 0, "keep only the newest N records (0: all); without it --control keeps 1000")
	if err := fs.Parse(args); err != nil {
		return cmdConfig{}, 2
	}
	bad := func(msg string) (cmdConfig, int) {
		_, _ = fmt.Fprintln(stderr, "pulsus-fake:", msg)
		return cmdConfig{}, 2
	}
	switch {
	case *flipSeries < 0:
		return bad("--flip-series must not be negative")
	case *flipPeriod < 2 || *flipPeriod%2 != 0:
		return bad("--flip-period must be even and at least 2")
	case *flipInterval < time.Second || *flipInterval%time.Second != 0:
		return bad("--flip-interval must be a positive whole number of seconds")
	case *delay < 0:
		return bad("--generate-delay must not be negative")
	case *maxRecords < 0:
		return bad("--max-records must not be negative")
	case *lists != "" && worlds[*lists] == nil:
		return bad("--lists must be small, large or skewed")
	case *slower <= 0:
		return bad("--lists-slower must be positive")
	}
	o := pulsusfake.Options{Generate: *generate, Traces: *traces, ClipToGrid: *clip, GenerateDelay: *delay, MaxRecords: *maxRecords}
	if *lists != "" {
		o.Lists = listgen.NewSource(worlds[*lists](), listgen.Options{Slower: *slower, MaxReads: 1})
	}
	// --control keeps 1,000 records unless --max-records is given: an explicit value wins, 0 too
	// (keep all; #591 code review r1 #3).
	set := false
	fs.Visit(func(f *flag.Flag) { set = set || f.Name == "max-records" })
	if *control && !set {
		o.MaxRecords = controlRecords
	}
	if *flipSeries > 0 {
		o.Flip = &pulsusfake.Flip{Series: *flipSeries, Period: *flipPeriod, IntervalS: int64(*flipInterval / time.Second)}
	}
	return cmdConfig{listen: *listen, dir: *dir, control: *control, opts: o}, 0
}

// controlRecords bounds the records a --control fake keeps (the oldest are dropped).
const controlRecords = 1000

// requestSummary is one record as GET /__fake/requests lists it (plan #63 §3.6).
type requestSummary struct {
	Transcript   string `json:"transcript"`
	Method       string `json:"method"`
	Path         string `json:"path"`
	Query        string `json:"query"` // Form.Get("query"): "" when absent
	Start        string `json:"start"`
	End          string `json:"end"`
	Step         string `json:"step"`
	Time         string `json:"time"`
	State        string `json:"state"` // "inflight", "completed" or "cancelled"
	ReceivedAtMs int64  `json:"receivedAtMs"`
	Test         bool   `json:"test,omitempty"` // a hook's body holds [TEST] (#763)
}

func summarise(r pulsusfake.Recorded) requestSummary {
	state := "inflight"
	switch {
	case r.Cancelled:
		state = "cancelled"
	case r.Completed:
		state = "completed"
	}
	return requestSummary{
		Transcript: r.Transcript, Method: r.Method, Path: r.Path,
		Query: r.Form.Get("query"), Start: r.Form.Get("start"), End: r.Form.Get("end"),
		Step: r.Form.Get("step"), Time: r.Form.Get("time"),
		State: state, ReceivedAtMs: r.ReceivedAt.UnixMilli(),
	}
}

// hooks are the receivers a --control fake plays (#763 §5.3): POST /__fake/hook/{status}/{id}
// answers that status and is listed, whether its body held [TEST] but never the body.
type hooks struct {
	mu   sync.Mutex
	recs []requestSummary // the newest controlRecords
}

func (h *hooks) list() []requestSummary {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.recs)
}

func (h *hooks) reset() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.recs = nil
}

// add lists a request; the newest controlRecords are kept.
func (h *hooks) add(r requestSummary) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.recs = append(h.recs, r)
	h.recs = h.recs[max(0, len(h.recs)-controlRecords):]
}

// serve answers a hook's request; false when the path or the method is not a hook's.
func (h *hooks) serve(w http.ResponseWriter, r *http.Request) bool {
	if h.serveJira(w, r) {
		return true
	}
	rest, ok := strings.CutPrefix(r.URL.Path, "/__fake/hook/")
	code, id, _ := strings.Cut(rest, "/")
	status, err := strconv.Atoi(code)
	if !ok || r.Method != http.MethodPost || err != nil || status < 200 || status > 599 || id == "" {
		return false
	}
	body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	h.add(requestSummary{Method: r.Method, Path: r.URL.Path, State: "completed", ReceivedAtMs: time.Now().UnixMilli(),
		Test: bytes.Contains(body, []byte("[TEST]"))})
	w.Header().Set("Content-Type", "text/plain")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, "ok")
	return true
}

const unknownControlRoute = `{"error":"pulsus-fake: unknown control route"}`

// newHandler is run's handler. control=false: every request is served and logged, then the
// records are reset (the dev fake keeps no history). control=true: /__fake/* is answered by the
// control routes and not recorded; every other request is served and logged, and its record stays
// listed from arrival (bounded by the fake's MaxRecords).
func newHandler(f *pulsusfake.Fake, control bool, log io.Writer) http.Handler {
	enc := json.NewEncoder(log)
	var mu sync.Mutex // one log line at a time
	serve := func(w http.ResponseWriter, r *http.Request) {
		sw := &statusWriter{ResponseWriter: w}
		rec := f.Serve(sw, r)
		mu.Lock()
		_ = enc.Encode(map[string]any{"method": rec.Method, "path": rec.Path, "transcript": rec.Transcript,
			"status": sw.status, "cancelled": rec.Cancelled})
		mu.Unlock()
	}
	if !control {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			serve(w, r)
			f.Reset() // the dev fake keeps no history: memory stays bounded
		})
	}
	hk := &hooks{}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case hk.serve(w, r):
		case r.URL.Path == "/__fake/requests":
			if r.Method != http.MethodGet {
				w.Header().Set("Allow", http.MethodGet)
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			recs := f.Requests()
			out := make([]requestSummary, 0, len(recs))
			for _, rec := range recs {
				out = append(out, summarise(rec))
			}
			out = append(out, hk.list()...)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(out)
		case r.URL.Path == "/__fake/reset":
			if r.Method != http.MethodPost {
				w.Header().Set("Allow", http.MethodPost)
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			f.Reset()
			hk.reset()
			w.WriteHeader(http.StatusNoContent)
		case strings.HasPrefix(r.URL.Path, "/__fake/"):
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, unknownControlRoute)
		default:
			serve(w, r)
		}
	})
}

// statusWriter records the status for the log line.
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (s *statusWriter) WriteHeader(code int) {
	if s.status == 0 {
		s.status = code
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusWriter) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	return s.ResponseWriter.Write(b)
}

func (s *statusWriter) Unwrap() http.ResponseWriter { return s.ResponseWriter }
