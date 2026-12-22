//go:build itest

package notifytest

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// SourcesStub is a local stand-in for incident.io's HTTP alert sources (#756), after its published
// API: one process-wide server whose events go to a source by the ID in the path. An unknown source
// is 404, a wrong token 401, an event without a title, a valid status or a deduplication key 422,
// and any other 202. It keeps alerts by key as the service documents it: firing opens one unless one
// is open, resolved closes the open one.
type SourcesStub struct {
	*httptest.Server
	mu      sync.Mutex
	sources map[string]*IncidentSource
}

// IncidentSource is one HTTP alert source: its events (Action is the status), its alerts (Triggers
// counts the firing events of each) and an optional answer script (call i, 0-based → status and
// Retry-After; status 0 or 202 accepts the event).
type IncidentSource struct {
	ID, Token string
	mu        sync.Mutex
	events    []Event
	alerts    []*Incident
	answer    func(i int) (int, string)
	refused   int
}

var (
	sourcesOnce sync.Once
	sources     *SourcesStub
)

// IncidentSources is the process-wide stub (started on first use, never closed).
func IncidentSources() *SourcesStub {
	sourcesOnce.Do(func() {
		sources = &SourcesStub{sources: map[string]*IncidentSource{}}
		sources.Server = httptest.NewServer(http.HandlerFunc(sources.serve))
	})
	return sources
}

const sourcePath = "/v2/alert_events/http/"

// NewSource registers a source with a random ID and token and answer (nil: always 202).
func (s *SourcesStub) NewSource(t testing.TB, answer func(i int) (int, string)) *IncidentSource {
	t.Helper()
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	r := &IncidentSource{ID: strings.ToUpper(hex.EncodeToString(b[:13])), Token: hex.EncodeToString(b[13:]), answer: answer}
	s.mu.Lock()
	s.sources[r.ID] = r
	s.mu.Unlock()
	return r
}

// SettingsURL is the source's URL as its set-up page shows it, on the service's own host; the
// notifier's Base option sends it here.
func (r *IncidentSource) SettingsURL() string { return "https://api.incident.io" + sourcePath + r.ID }

func (s *SourcesStub) serve(w http.ResponseWriter, req *http.Request) {
	raw, err := io.ReadAll(io.LimitReader(req.Body, 1<<20))
	reply := func(code int, body string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_, _ = w.Write([]byte(body))
	}
	id, ok := strings.CutPrefix(req.URL.Path, sourcePath)
	s.mu.Lock()
	r := s.sources[id]
	s.mu.Unlock()
	if !ok || r == nil || err != nil || req.Method != http.MethodPost || req.URL.RawQuery != "" {
		reply(http.StatusNotFound, `{"type":"not_found","status":404}`)
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if req.Header.Get("Authorization") != "Bearer "+r.Token {
		r.refused++
		reply(http.StatusUnauthorized, `{"type":"authentication_error","status":401}`)
		return
	}
	var ev struct {
		Title  string `json:"title"`
		Status string `json:"status"`
		Key    string `json:"deduplication_key"`
	}
	if json.Unmarshal(raw, &ev) != nil || ev.Title == "" || ev.Key == "" || (ev.Status != "firing" && ev.Status != "resolved") {
		r.refused++
		reply(http.StatusUnprocessableEntity, `{"type":"validation_error","status":422}`)
		return
	}
	i := len(r.events)
	r.events = append(r.events, Event{At: time.Now(), Done: time.Now(), Header: req.Header.Clone(), Raw: raw, Action: ev.Status, Dedup: ev.Key})
	if r.answer != nil {
		if code, ra := r.answer(i); code != 0 && code != http.StatusAccepted {
			if ra != "" {
				w.Header().Set("Retry-After", ra)
			}
			reply(code, `{"status":`+strconv.Itoa(code)+`}`)
			return
		}
	}
	var open *Incident
	for _, a := range r.alerts {
		if a.Dedup == ev.Key && !a.Resolved {
			open = a
		}
	}
	switch {
	case ev.Status == "firing" && open == nil:
		r.alerts = append(r.alerts, &Incident{Dedup: ev.Key, Triggers: 1})
	case ev.Status == "firing":
		open.Triggers++
	case open != nil:
		open.Resolved = true
	}
	reply(http.StatusAccepted, `{"status":"accepted","message":"Event accepted for processing","deduplication_key":"`+ev.Key+`"}`)
}

// Events returns the valid events received (accepted or not), in arrival order.
func (r *IncidentSource) Events() []Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]Event(nil), r.events...)
}

// Refused is the number of requests refused before the answer script: a wrong token or an invalid event.
func (r *IncidentSource) Refused() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.refused
}

// Alerts returns copies of the alerts, in creation order.
func (r *IncidentSource) Alerts() []Incident {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]Incident, 0, len(r.alerts))
	for _, a := range r.alerts {
		out = append(out, *a)
	}
	return out
}

// ResolveByHand resolves every open alert, as a person does there.
func (r *IncidentSource) ResolveByHand() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, a := range r.alerts {
		a.Resolved = true
	}
}
