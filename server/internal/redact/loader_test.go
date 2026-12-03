package redact

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// fakeSource answers RedactionPolicyIfChanged from a list of (version, document) answers, one
// per call, and records each call's known version.
type fakeSource struct {
	mu      sync.Mutex
	answers []answer
	known   []int64
	before  func() // runs before the answer (after the loader's capture)
}

type answer struct {
	version int64
	doc     string
	err     error
}

func (f *fakeSource) RedactionPolicyIfChanged(_ context.Context, known int64) (int64, []byte, error) {
	f.mu.Lock()
	a := f.answers[0]
	if len(f.answers) > 1 {
		f.answers = f.answers[1:]
	}
	f.known = append(f.known, known)
	before := f.before
	f.mu.Unlock()
	if before != nil {
		before()
	}
	if a.err != nil {
		return 0, nil, a.err
	}
	if a.version == known {
		return a.version, nil, nil
	}
	return a.version, []byte(a.doc), nil
}

func keyDoc(key string) string {
	return `{"schemaVersion":1,"protectedKeys":["` + key + `"]}`
}

func newTestLoader(t *testing.T, maxOrgs int) *loader {
	t.Helper()
	l, err := NewLoader(LoaderOptions{MaxOrgs: maxOrgs})
	if err != nil {
		t.Fatal(err)
	}
	return l.(*loader)
}

// countCompiles installs a compileHook counting compiles.
func countCompiles(t *testing.T) *int {
	t.Helper()
	var mu sync.Mutex
	n := new(int)
	compileHook = func(core.OrgID, int64) { mu.Lock(); *n++; mu.Unlock() }
	t.Cleanup(func() { compileHook = nil })
	return n
}

func masks(t *testing.T, p Policy, key string) bool {
	t.Helper()
	out, err := p.Apply(key, "v")
	if err != nil {
		t.Fatal(err)
	}
	return out == MaskValue
}

// TestLoaderVersionCache (T18-024): the loader passes its cached version, compiles only a new
// one, and a new version applies at once.
func TestLoaderVersionCache(t *testing.T) {
	n := countCompiles(t)
	l := newTestLoader(t, 0)
	org := core.OrgID{1}
	src := &fakeSource{answers: []answer{{1, keyDoc("k1"), nil}, {1, keyDoc("k1"), nil}, {2, keyDoc("k2"), nil}}}
	var compiles []int
	var last Policy
	for range 3 {
		p, err := l.PolicyFor(context.Background(), org, src)
		if err != nil {
			t.Fatal(err)
		}
		compiles = append(compiles, *n)
		last = p
	}
	if want := []int64{0, 1, 1}; !equalInts(src.known, want) {
		t.Errorf("known %v, want %v", src.known, want)
	}
	if !equalInts(compiles, []int{1, 1, 2}) {
		t.Errorf("compiles %v, want [1 1 2]", compiles)
	}
	if !masks(t, last, "k2") {
		t.Error("the v2 key is not masked on call 3")
	}
	// No row: the default policy, nothing cached.
	p, err := l.PolicyFor(context.Background(), core.OrgID{2}, &fakeSource{answers: []answer{{0, "", nil}}})
	if err != nil || !masks(t, p, "password") || masks(t, p, "k2") {
		t.Errorf("no row: %v, want the default policy", err)
	}
}

func equalInts[T comparable](a, b []T) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// TestLoaderFailures (T16-019): an unusable document is ErrPolicy (without its content) and
// counted as compile; a failed read is not ErrPolicy and is counted as read.
func TestLoaderFailures(t *testing.T) {
	l := newTestLoader(t, 0)
	compile0, read0 := testutil.ToFloat64(failures.WithLabelValues("compile")), testutil.ToFloat64(failures.WithLabelValues("read"))
	_, err := l.PolicyFor(context.Background(), core.OrgID{3}, &fakeSource{answers: []answer{{3, `{"schemaVersion":99}`, nil}}})
	if !errors.Is(err, ErrPolicy) || strings.Contains(err.Error(), "99") {
		t.Errorf("bad document: %v, want ErrPolicy without the document", err)
	}
	if d := testutil.ToFloat64(failures.WithLabelValues("compile")) - compile0; d != 1 {
		t.Errorf("failures{compile} +%v, want +1", d)
	}
	_, err = l.PolicyFor(context.Background(), core.OrgID{3}, &fakeSource{answers: []answer{{err: io.ErrUnexpectedEOF}}})
	if err == nil || errors.Is(err, ErrPolicy) {
		t.Errorf("read failure: %v, want a non-ErrPolicy error", err)
	}
	if d := testutil.ToFloat64(failures.WithLabelValues("read")) - read0; d != 1 {
		t.Errorf("failures{read} +%v, want +1", d)
	}
	if len(l.m) != 0 {
		t.Errorf("%d cached entries after failures, want 0", len(l.m))
	}
}

// TestLoaderEvicts: past MaxOrgs the least recently used organisation is evicted.
func TestLoaderEvicts(t *testing.T) {
	n := countCompiles(t)
	l := newTestLoader(t, 2)
	src := func() *fakeSource { return &fakeSource{answers: []answer{{1, keyDoc("k"), nil}}} }
	for _, org := range []core.OrgID{{0xa}, {0xb}, {0xc}} {
		if _, err := l.PolicyFor(context.Background(), org, src()); err != nil {
			t.Fatal(err)
		}
	}
	if *n != 3 || len(l.m) != 2 {
		t.Fatalf("compiles %d, cache %d; want 3 and 2", *n, len(l.m))
	}
	if _, err := l.PolicyFor(context.Background(), core.OrgID{0xa}, src()); err != nil {
		t.Fatal(err)
	}
	if *n != 4 || len(l.m) != 2 {
		t.Errorf("A again: compiles %d, cache %d; want 4 (recompiled) and 2", *n, len(l.m))
	}
}

// TestLoaderStaleCompileLoses (T16-019): a slow compile of an older version never replaces a
// newer cached one, and a render keeps the policy it captured even if the entry is evicted.
func TestLoaderStaleCompileLoses(t *testing.T) {
	l := newTestLoader(t, 0)
	org := core.OrgID{4}
	release := make(chan struct{})
	blocked := make(chan struct{})
	compileHook = func(_ core.OrgID, v int64) {
		if v == 2 {
			close(blocked)
			<-release
		}
	}
	t.Cleanup(func() { compileHook = nil })
	var r1 Policy
	var r1err error
	done := make(chan struct{})
	go func() {
		defer close(done)
		r1, r1err = l.PolicyFor(context.Background(), org, &fakeSource{answers: []answer{{2, keyDoc("k2"), nil}}})
	}()
	select {
	case <-blocked:
	case <-done:
		t.Fatal("R1 returned without compiling v2")
	}
	if _, err := l.PolicyFor(context.Background(), org, &fakeSource{answers: []answer{{3, keyDoc("k3"), nil}}}); err != nil {
		t.Fatal(err)
	}
	close(release)
	<-done
	if r1err != nil || !masks(t, r1, "k2") {
		t.Fatalf("R1: %v, want the v2 policy", r1err)
	}
	if e := l.m[org]; e == nil || e.version != 3 {
		t.Fatalf("cached %+v, want v3", e)
	}
	src := &fakeSource{answers: []answer{{3, keyDoc("k3"), nil}}}
	p, err := l.PolicyFor(context.Background(), org, src)
	if err != nil || src.known[0] != 3 || !masks(t, p, "k3") {
		t.Errorf("R3: known %v, %v; want known 3 and k3 masked", src.known, err)
	}
	// The entry is evicted between the capture and the read: the captured policy is returned.
	evict := &fakeSource{answers: []answer{{3, keyDoc("k3"), nil}}, before: func() {
		l.mu.Lock()
		delete(l.m, org)
		l.mu.Unlock()
	}}
	p, err = l.PolicyFor(context.Background(), org, evict)
	if err != nil || evict.known[0] != 3 || !masks(t, p, "k3") {
		t.Errorf("evicted: known %v, %v; want the captured v3 policy", evict.known, err)
	}
}
