package tracegen

import (
	"encoding/json"
	"fmt"
	"io"
	"slices"
	"strconv"
)

// maxLineSpans is the most steps of a made-up trace that WriteLines takes.
const maxLineSpans = 2000

// WriteLines writes a small and faultless trace as the lines of the API (TraceLine, ADR-0099): the
// fixtures that the server's own writer, the worker that reads them and the stub are held against.
func WriteLines(w io.Writer, t Trace) error {
	var spans []*Span
	place := map[string]int{}
	for sp := range t.Spans {
		if p, ok := place[sp.Parent]; len(spans) == maxLineSpans || sp.End == 0 || ok && spans[p].Start > sp.Start || !ok && len(spans) > 0 {
			return fmt.Errorf("tracegen: %s is too large or has faults", t.ID)
		}
		place[sp.ID] = len(spans)
		spans = append(spans, sp)
	}
	names, keys, texts := &index{}, &index{}, &index{}
	attrs := func(of []Attr) []any {
		out := []any{}
		for _, a := range of {
			typ := map[string]string{"string": "s", "int": "i", "float": "d", "bool": "b"}[typeOf(a.Value)]
			out = append(out, []any{keys.of(a.Key), typ, texts.of(text(a.Value))})
		}
		return out
	}
	start, n := spans[0].Start, len(spans)
	column := func(f func(i int, sp *Span) any) []any {
		out := make([]any, n)
		for i, sp := range spans {
			out[i] = f(i, sp)
		}
		return out
	}
	// The end of what is below a step: the last one that has it above.
	end := make([]int, n)
	for i := n - 1; i >= 0; i-- {
		end[i] = max(end[i], i+1)
		if p, ok := place[spans[i].Parent]; ok {
			end[p] = max(end[p], end[i])
		}
	}
	var resources []*Resource
	resAttrs := []any{}
	resourceOf := column(func(_ int, sp *Span) any {
		at := slices.Index(resources, sp.Res)
		if at < 0 {
			at = len(resources)
			resources = append(resources, sp.Res)
			resAttrs = append(resAttrs, attrs(sp.Res.Attrs))
		}
		return at
	})
	zero := column(func(int, *Span) any { return 0 })
	tree := object{"t": "tree", "at": 0, "end": end, "resource": resourceOf, "hidden": zero, "flags": zero,
		"span_id": column(func(_ int, sp *Span) any { return sp.ID }),
		"parent": column(func(_ int, sp *Span) any {
			if p, ok := place[sp.Parent]; ok {
				return p
			}
			return -1
		}),
		"start":  column(func(_ int, sp *Span) any { return sp.Start - start }),
		"dur":    column(func(_ int, sp *Span) any { return sp.End - sp.Start }),
		"name":   column(func(_ int, sp *Span) any { return names.of(sp.Name) }),
		"kind":   column(func(_ int, sp *Span) any { return sp.Kind }),
		"status": column(func(_ int, sp *Span) any { return sp.Status }),
	}
	detail := object{"t": "detail", "at": 0,
		"attrs": column(func(_ int, sp *Span) any { return attrs(sp.Attrs) }),
		"events": column(func(_ int, sp *Span) any {
			out := []any{}
			for _, e := range sp.Events {
				var at any = e.At - start
				if d := e.At - start; e.At == 0 || d >= 1<<53 || d <= -1<<53 { // it says nothing, or not exactly
					at = nil
				}
				out = append(out, []any{at, e.Name, attrs(e.Attrs)})
			}
			return out
		}),
		"links": column(func(_ int, sp *Span) any {
			out := []any{}
			for _, l := range sp.Links {
				out = append(out, []any{l.Trace, l.Span})
			}
			return out
		}),
		"message": column(func(_ int, sp *Span) any { return sp.Message }),
	}
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	for _, line := range []object{
		{"t": "head", "trace_id": t.ID, "start_ns": strconv.FormatInt(start, 10), "spans": n, "total": n, "names": names.list(), "keys": keys.list(), "cut": nil},
		{"t": "texts", "at": 0, "v": texts.list()},
		{"t": "resource", "at": 0, "attrs": resAttrs},
		tree,
		detail,
		{"t": "end", "completeness": object{"truncated": false, "warnings": []string{}, "infos": []string{}}},
	} {
		if err := enc.Encode(line); err != nil {
			return err
		}
	}
	return nil
}

// index gives each text a place, in the order they come.
type index struct {
	at map[string]int
	v  []string
}

func (x *index) of(s string) int {
	n, ok := x.at[s]
	if !ok {
		if x.at == nil {
			x.at = map[string]int{}
		}
		n = len(x.v)
		x.at[s] = n
		x.v = append(x.v, s)
	}
	return n
}

func (x *index) list() []string { return append([]string{}, x.v...) }
