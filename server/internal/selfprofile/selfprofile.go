// Package selfprofile takes the server's own profiles (CPU, memory, goroutines, locks and blocking) and sends them
// to a PulsusDB, if the operator asks for it (T19-020). It is one goroutine that holds one round at a time: a source
// that is slow, away or refuses costs that round and nothing else.
package selfprofile

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"runtime"
	"runtime/pprof"
	"strings"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/pushto"
)

// Service is the name under which the server's profiles are found.
const Service = "pulsus-dash"

// The cost of what is watched: one in mutexFraction contentions, and one blocked wait in blockRate ns of waiting.
const (
	mutexFraction = 10
	blockRate     = 1_000_000
)

// maxPush bounds the sending of one round; with a short interval it is half of that.
const maxPush = 10 * time.Second

// quiet is how long a new outage isn't said after the last one was, for a source that comes and goes.
const quiet = time.Hour

// Options say where the profiles go and what they are called.
type Options struct {
	URL              string // the PulsusDB's address, without a path of a route
	Tenant, Database string // "" sends no header
	Credentials      string // user:password, or ""
	Version, Node    string
	Interval         time.Duration
	Logger           *slog.Logger
	Registerer       prometheus.Registerer
}

// Profiler takes and sends the profiles while Run runs.
type Profiler struct {
	o       Options
	push    *pusher
	log     *slog.Logger
	done    *prometheus.CounterVec
	before  map[string]totals
	failing bool
	said    time.Time
}

// kinds are the profiles beside CPU, by their names in the runtime. What grow marks counts from the start of the
// process, so what was there a round before is taken away.
var kinds = []struct {
	name string
	grow func(valueType) bool
}{
	{"heap", func(t valueType) bool { return strings.HasPrefix(t.typ, "alloc_") }},
	{"goroutine", nil},
	{"mutex", all},
	{"block", all},
}

func all(valueType) bool { return true }

var off sync.Once

// Off stops the runtime's sampling of memory. The runtime samples in each program that this package is linked into,
// so a server whose option is off calls it once.
func Off() { off.Do(func() { runtime.MemProfileRate = 0 }) }

// New builds a profiler; nothing is taken before Run.
func New(o Options) (*Profiler, error) {
	push, err := newPusher(o)
	if err != nil {
		return nil, err
	}
	p := &Profiler{o: o, push: push, log: o.Logger, before: map[string]totals{}, done: prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "dash_selftelemetry_profiles_total", Help: "The server's own profiles by kind and by what became of them (sent, dropped)."},
		[]string{"kind", "result"})}
	if err := o.Registerer.Register(p.done); err != nil {
		return nil, fmt.Errorf("self-telemetry metrics: %w", err)
	}
	return p, nil
}

// Run takes a round of profiles each interval and sends it, until ctx ends. The CPU is watched all the time, so its
// amounts are true. The round that ctx cuts isn't sent.
func (p *Profiler) Run(ctx context.Context) {
	// A fault in here must never end the server.
	defer func() {
		if r := recover(); r != nil {
			p.log.Error("self_profiles_stopped", "error", fmt.Sprint(r))
		}
	}()
	runtime.SetMutexProfileFraction(mutexFraction)
	runtime.SetBlockProfileRate(blockRate)
	defer func() {
		runtime.SetMutexProfileFraction(0)
		runtime.SetBlockProfileRate(0)
	}()
	for _, k := range kinds {
		if k.grow != nil {
			_, _ = p.take(k.name, k.grow, 0) // where the counting begins
		}
	}
	last := time.Now()
	cpu := startCPU()
	defer func() { cpu.stop() }()
	tick := time.NewTicker(p.o.Interval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		if ctx.Err() != nil {
			return
		}
		cpu.stop()
		taken := cpu
		cpu = startCPU()
		now := time.Now()
		p.round(ctx, taken, now.Sub(last))
		last = now
	}
}

// round sends what was taken in the time that has passed.
func (p *Profiler) round(ctx context.Context, cpu *cpuWatch, passed time.Duration) {
	ctx, cancel := context.WithTimeout(ctx, min(maxPush, p.o.Interval/2))
	defer cancel()
	var first error
	send := func(kind string, prof *profile, err error) {
		if err == nil && len(prof.samples) == 0 {
			return // nothing waited, or nothing ran
		}
		if err == nil && ctx.Err() != nil {
			err = pushto.Why(ctx.Err()) // out of time: the rest of the round is dropped
		}
		var body []byte
		if err == nil {
			body, err = prof.encode()
		}
		if err == nil {
			err = p.push.send(ctx, kind, body)
		}
		if err == nil {
			p.done.WithLabelValues(kind, "sent").Inc()
			return
		}
		p.done.WithLabelValues(kind, "dropped").Inc()
		if first == nil {
			first = fmt.Errorf("%s: %w", kind, err)
		}
	}
	prof, err := cpu.profile()
	send("cpu", prof, err)
	for _, k := range kinds {
		prof, err := p.take(k.name, k.grow, passed)
		send(k.name, prof, err)
	}
	if !errors.Is(ctx.Err(), context.Canceled) { // the server is stopping
		p.say(first)
	}
}

// say logs that profiles are dropped when that begins, and that they arrive again; not each time.
func (p *Profiler) say(err error) {
	switch {
	case err != nil && !p.failing && (p.said.IsZero() || time.Since(p.said) >= quiet):
		p.said = time.Now()
		p.failing = true
		p.log.Warn("self_profiles_dropped", "error", err.Error(), "help", "the server's own profiles don't arrive; it goes on trying and says no more of it until they do")
	case err == nil && p.failing:
		p.failing = false
		p.log.Info("self_profiles_sent", "help", "the server's own profiles arrive again")
	}
}

// take reads one of the runtime's profiles; with grow, only what has come since the last time.
func (p *Profiler) take(name string, grow func(valueType) bool, passed time.Duration) (*profile, error) {
	var b bytes.Buffer
	if err := pprof.Lookup(name).WriteTo(&b, 0); err != nil {
		return nil, err
	}
	prof, err := decode(b.Bytes())
	if err != nil || grow == nil {
		return prof, err
	}
	now := prof.totals()
	prof.since(p.before[name], grow)
	p.before[name] = now
	prof.duration = int64(passed)
	return prof, nil
}

// cpuWatch is one time in which the CPU is watched.
type cpuWatch struct {
	b    bytes.Buffer
	err  error
	once sync.Once
}

// startCPU begins a watch. It fails if somebody else in the process watches the CPU.
func startCPU() *cpuWatch {
	w := &cpuWatch{}
	w.err = pprof.StartCPUProfile(&w.b)
	return w
}

func (w *cpuWatch) stop() {
	w.once.Do(func() {
		if w.err == nil {
			pprof.StopCPUProfile()
		}
	})
}

func (w *cpuWatch) profile() (*profile, error) {
	if w.err != nil {
		return nil, w.err
	}
	return decode(w.b.Bytes())
}
