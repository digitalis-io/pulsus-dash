package tracegen

import (
	"fmt"
	"math/rand/v2"
	"strings"
)

// The sizes of the large traces.
const (
	wideSteps = 100_000
	deepSteps = 5_000
	overSteps = 260_000
	// overText makes a step of `over` about 1,100 bytes, so that the trace passes 256 MB, too.
	overText = 700
)

func spanID(n int) string { return fmt.Sprintf("%016x", uint64(n)+1) } //nolint:gosec // n >= 0

func place(name string) *Resource {
	return &Resource{Attrs: []Attr{{"service.name", mark + name}, {"k8s.pod.name", mark + name + "-0"}}}
}

// batches is a job of steps in all: 16 workers side by side, each batch with 24 steps under it. It is
// made while it is read. text is put on each step.
func batches(id string, start int64, steps int, text string) Trace {
	const inBatch, workers, took = 25, 16, 400
	n := (steps - 1 + inBatch - 1) / inBatch
	end := start + int64((n+workers-1)/workers)*(took+5)*ms + 10*ms
	return Trace{ID: id, Spans: func(yield func(*Span) bool) {
		res := map[string]*Resource{}
		for _, p := range []string{"scheduler", "worker", "catalogue", "pricing", "inventory", "search"} {
			res[p] = place(p)
		}
		if !yield(&Span{ID: spanID(0), Name: "reprice catalogue", Kind: kindInternal, Start: start, End: end, Res: res["scheduler"]}) {
			return
		}
		for i := 1; i < steps; i++ {
			b, k := (i-1)/inBatch, (i-1)%inBatch
			from := start + int64(b/workers)*(took+5)*ms + int64(b%workers)*ms/4
			head := 1 + b*inBatch
			sp := &Span{ID: spanID(i), Parent: spanID(head), Kind: kindClient}
			if text != "" {
				sp.Attrs = []Attr{{"note", text}}
			}
			switch {
			case k == 0:
				sp.Parent, sp.Name, sp.Kind, sp.Res = spanID(0), "reprice batch", kindServer, res["worker"]
				sp.Start, sp.End = from, from+took*ms
			case k%2 == 1:
				sp.Name, sp.Res = "call "+[]string{"catalogue", "pricing", "inventory", "search"}[k/2%4], res["worker"]
				sp.Start = from + int64(k)*15*ms
				sp.End = sp.Start + 24*ms
			default:
				p := []string{"catalogue", "pricing", "inventory", "search"}[(k-1)/2%4]
				sp.Parent, sp.Name, sp.Kind, sp.Res = spanID(i-1), "POST /"+p, kindServer, res[p]
				sp.Start = from + int64(k-1)*15*ms + ms
				sp.End = sp.Start + 21*ms
				if rand.New(rand.NewPCG(uint64(i), 1)).IntN(250) == 0 { //nolint:gosec // made-up data; i > 0
					sp.Status, sp.Message = statusError, "table is stale"
				}
			}
			if !yield(sp) {
				return
			}
		}
	}}
}

// Batches is such a job of any size from the time of the named traces on; each step has textBytes of text of its own in one
// attribute, for tests of what a large trace costs.
func Batches(id string, steps, textBytes int) Trace {
	t := batches(id, namedAt, steps, strings.Repeat("0123456789", textBytes/10))
	if textBytes == 0 {
		return t
	}
	return Trace{ID: id, Spans: func(yield func(*Span) bool) {
		n := 0
		for sp := range t.Spans {
			for i := range sp.Attrs {
				if sp.Attrs[i].Key == "note" {
					sp.Attrs[i].Value = fmt.Sprintf("%d %s", n, sp.Attrs[i].Value)
				}
			}
			if n++; !yield(sp) {
				return
			}
		}
	}}
}

func wide(id string, start int64) Trace { return batches(id, start, wideSteps, "") }

func over(id string, start int64) Trace {
	return batches(id, start, overSteps, strings.Repeat("0123456789", overText/10))
}

// deep is a chain: each step calls the next one, and all wait for the last.
func deep(id string, start int64) Trace {
	return Trace{ID: id, Spans: func(yield func(*Span) bool) {
		res := place("walker")
		for i := range deepSteps {
			sp := &Span{ID: spanID(i), Name: "visit", Kind: kindInternal, Res: res,
				Start: start + int64(i)*ms/10, End: start + int64(2*deepSteps-i)*ms/10}
			if i > 0 {
				sp.Parent = spanID(i - 1)
			}
			if !yield(sp) {
				return
			}
		}
	}}
}
