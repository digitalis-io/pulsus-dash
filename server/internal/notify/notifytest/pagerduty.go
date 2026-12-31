//go:build itest

package notifytest

import (
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"testing"
	"time"
)

// EventsStub is a local stand-in for the PagerDuty Events API v2 enqueue endpoint (#754): one
// process-wide server whose events are routed by routing key, so parallel tests share it. It
// answers 202 to a valid event; an unknown routing key or an invalid event is 400. It keeps
// incidents by dedup key as the service does: a trigger opens one unless one is open (then it
// updates it), a resolve resolves the open one.
type EventsStub struct {
	*httptest.Server
	mu     sync.Mutex
	routes map[string]*EventsRoute
}

// Event is one event an EventsRoute received: the raw body as sent, its decoded members and the
// time it arrived.
type Event struct {
	At time.Time
	// Done is when the stub answered (after any delay).
	Done   time.Time
	Header http.Header
	Raw    []byte
	Action string
	Dedup  string
}

// Incident is one incident of an EventsRoute: its dedup key, whether it is resolved and how many
// triggers it absorbed.
type Incident struct {
	Dedup    string
	Resolved bool
	Triggers int
}

// EventsRoute is one routing key's service: its events, its incidents, and an optional answer
// script (call i, 0-based → status and Retry-After; status 0 or 202 accepts the event).
type EventsRoute struct {
	Key       string
	mu        sync.Mutex
	events    []Event
	incidents []*Incident
	answer    func(i int) (int, string)
	delay     func(i int) time.Duration
	calls     int
}

// SetDelay makes call i (0-based) wait delay(i) before it is answered: the request stays in
// flight at the sender.
func (r *EventsRoute) SetDelay(delay func(i int) time.Duration) {
	r.mu.Lock()
	r.delay = delay
	r.mu.Unlock()
}

var (
	eventsOnce sync.Once
	events     *EventsStub
)

// PagerDutyEvents is the process-wide stub (started on first use, never closed).
func PagerDutyEvents() *EventsStub {
	eventsOnce.Do(func() {
		events = &EventsStub{routes: map[string]*EventsRoute{}}
		events.Server = httptest.NewServer(http.HandlerFunc(events.serve))
	})
	return events
}

// URL of the enqueue endpoint.
func (s *EventsStub) EnqueueURL() string { return s.URL + "/v2/enqueue" }

const keyAlphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"

// NewRoute registers a fresh random 32-character routing key with answer (nil: always 202).
func (s *EventsStub) NewRoute(t testing.TB, answer func(i int) (int, string)) *EventsRoute {
	t.Helper()
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	for i := range b {
		b[i] = keyAlphabet[int(b[i])%len(keyAlphabet)]
	}
	r := &EventsRoute{Key: string(b[:]), answer: answer}
	s.mu.Lock()
	s.routes[r.Key] = r
	s.mu.Unlock()
	return r
}

func (s *EventsStub) serve(w http.ResponseWriter, req *http.Request) {
	raw, err := io.ReadAll(io.LimitReader(req.Body, 1<<20))
	var ev struct {
		RoutingKey  string          `json:"routing_key"`
		EventAction string          `json:"event_action"`
		DedupKey    string          `json:"dedup_key"`
		Payload     json.RawMessage `json:"payload"`
	}
	invalid := func() {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"status":"invalid event","message":"Event object is invalid","errors":["invalid"]}`))
	}
	if err != nil || req.Method != http.MethodPost || req.URL.Path != "/v2/enqueue" || json.Unmarshal(raw, &ev) != nil {
		invalid()
		return
	}
	s.mu.Lock()
	r := s.routes[ev.RoutingKey]
	s.mu.Unlock()
	if r == nil || ev.DedupKey == "" || (ev.EventAction != "trigger" && ev.EventAction != "resolve") ||
		(ev.EventAction == "trigger" && len(ev.Payload) == 0) {
		invalid()
		return
	}
	r.mu.Lock()
	r.events = append(r.events, Event{At: time.Now(), Header: req.Header.Clone(), Raw: raw, Action: ev.EventAction, Dedup: ev.DedupKey})
	i := r.calls
	r.calls++
	code, ra := 0, ""
	if r.answer != nil {
		code, ra = r.answer(i)
	}
	var wait time.Duration
	if r.delay != nil {
		wait = r.delay(i)
	}
	if wait > 0 {
		r.mu.Unlock()
		time.Sleep(wait)
		r.mu.Lock()
	}
	r.events[i].Done = time.Now()
	if code != 0 && code != http.StatusAccepted {
		r.mu.Unlock()
		if ra != "" {
			w.Header().Set("Retry-After", ra)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_, _ = w.Write([]byte(`{"status":"error","message":"` + strconv.Itoa(code) + `"}`))
		return
	}
	var open *Incident
	for _, in := range r.incidents {
		if in.Dedup == ev.DedupKey && !in.Resolved {
			open = in
		}
	}
	switch {
	case ev.EventAction == "trigger" && open == nil:
		r.incidents = append(r.incidents, &Incident{Dedup: ev.DedupKey, Triggers: 1})
	case ev.EventAction == "trigger":
		open.Triggers++
	case open != nil:
		open.Resolved = true
	}
	r.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	_, _ = w.Write([]byte(`{"status":"success","message":"Event processed","dedup_key":"` + ev.DedupKey + `"}`))
}

// Events returns the events received (accepted or not), in arrival order.
func (r *EventsRoute) Events() []Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]Event(nil), r.events...)
}

// ResolveByHand resolves every open incident, as a person does there.
func (r *EventsRoute) ResolveByHand() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, in := range r.incidents {
		in.Resolved = true
	}
}

// Incidents returns copies of the incidents, in creation order.
func (r *EventsRoute) Incidents() []Incident {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]Incident, 0, len(r.incidents))
	for _, in := range r.incidents {
		out = append(out, *in)
	}
	return out
}
