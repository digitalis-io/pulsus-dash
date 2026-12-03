package redact

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// LoaderOptions configure NewLoader.
type LoaderOptions struct {
	MaxOrgs int // cached organisations; 0 = 4096
	// Registerer receives pulsus_redaction_policy_failures_total (nil: kept unregistered).
	Registerer prometheus.Registerer
	Logger     *slog.Logger
}

// defaultMaxOrgs is the cache size of a zero LoaderOptions.MaxOrgs.
const defaultMaxOrgs = 4096

// failures is pulsus_redaction_policy_failures_total{stage=read|compile|apply}: one per process,
// shared by every loader and policy.
var failures = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "pulsus_redaction_policy_failures_total",
	Help: "Redaction policy failures by stage: read (the version read failed), compile (an unusable stored document), apply (Apply failed)."},
	[]string{"stage"})

// compileHook, when set (tests), runs before each compile of a fetched document.
var compileHook func(org core.OrgID, version int64)

// loader caches one compiled policy per organisation, keyed by the row's version.
type loader struct {
	mu     sync.Mutex // guards m and tick only; never held across a read or a compile
	m      map[core.OrgID]*entry
	max    int
	tick   uint64
	logger *slog.Logger
}

// entry is an immutable cached pair; lastUsed is the loader's tick of its last hit (under mu).
type entry struct {
	version  int64
	policy   Policy
	lastUsed uint64
}

// NewLoader returns the per-process policy cache (one per process, §3.6) and registers the
// failure counter on o.Registerer (an AlreadyRegisteredError is tolerated).
func NewLoader(o LoaderOptions) (Loader, error) {
	if o.MaxOrgs <= 0 {
		o.MaxOrgs = defaultMaxOrgs
	}
	if o.Logger == nil {
		o.Logger = slog.New(slog.DiscardHandler)
	}
	if o.Registerer != nil {
		if err := o.Registerer.Register(failures); err != nil {
			var are prometheus.AlreadyRegisteredError
			if !errors.As(err, &are) {
				return nil, fmt.Errorf("redact: metrics: %w", err)
			}
		}
	}
	return &loader{m: make(map[core.OrgID]*entry), max: o.MaxOrgs, logger: o.Logger}, nil
}

// PolicyFor returns org's policy for one render (§3.6). It captures the cached pair, reads the
// row's version through src (the render's transaction, so a save committed before it applies
// on every replica), and then: no row → Default(); the cached version → the captured policy (an
// eviction or a replacement meanwhile cannot change it); a new version → Parse and Compile
// outside the lock, cached only when no newer version is (compare-and-set). A failed read is a
// plain error (stage read); an unusable document wraps ErrPolicy (stage compile) and is not
// cached. Errors and logs never carry the document.
func (l *loader) PolicyFor(ctx context.Context, org core.OrgID, src Source) (Policy, error) {
	l.mu.Lock()
	var captured entry
	if e := l.m[org]; e != nil {
		l.tick++
		e.lastUsed = l.tick
		captured = *e
	}
	l.mu.Unlock()
	v, doc, err := src.RedactionPolicyIfChanged(ctx, captured.version)
	switch {
	case err != nil:
		failures.WithLabelValues("read").Inc()
		return nil, fmt.Errorf("redact: read the policy version: %w", err)
	case v == 0:
		return Default(), nil
	case v == captured.version && captured.policy != nil:
		return captured.policy, nil
	}
	if compileHook != nil {
		compileHook(org, v)
	}
	p, err := compileDoc(doc)
	if err != nil {
		failures.WithLabelValues("compile").Inc()
		l.logger.WarnContext(ctx, "redaction_policy_unusable", "org", org.String(), "version", v, "stage", "compile")
		return nil, fmt.Errorf("%w: org policy v%d", ErrPolicy, v)
	}
	l.store(org, v, p)
	return p, nil
}

// compileDoc parses (under the stored bound) and compiles a stored document.
func compileDoc(doc []byte) (Policy, error) {
	d, err := ParseStored(doc)
	if err != nil {
		return nil, err
	}
	return Compile(d)
}

// store caches (v, p) for org unless a newer version is cached, then evicts the least recently
// used entries past the limit (the map entry only: a render holding a policy keeps it).
func (l *loader) store(org core.OrgID, v int64, p Policy) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if e := l.m[org]; e != nil && e.version >= v {
		return
	}
	l.tick++
	l.m[org] = &entry{version: v, policy: p, lastUsed: l.tick}
	for len(l.m) > l.max {
		var oldest core.OrgID
		var at uint64
		first := true
		for k, e := range l.m {
			if k != org && (first || e.lastUsed < at) {
				oldest, at, first = k, e.lastUsed, false
			}
		}
		if first {
			return
		}
		delete(l.m, oldest)
	}
}
