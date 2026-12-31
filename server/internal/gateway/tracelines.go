package gateway

import (
	"encoding/json"
	"strconv"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// The lines of one trace (`TraceLine`, T04-020). A text is sent once, right before the first line that uses it, so the tree
// is there before the attributes.

const (
	treeSteps   = 10_000 // steps of a line `tree`
	detailSteps = 2_000  // of a line `detail`
	// lineBytes is where a line of texts, resources or details ends, and how much of a longer one is held.
	lineBytes = 256 << 10
)

type traceLines struct {
	tr     *pulsusdb.Trace
	tree   *tracefacts.Tree
	c      *tracefacts.Choice
	names  []int32  // the place of a name in the head, -1 before it has one
	places []int32  // likewise of the resources
	texts  []int32  // of the values, in the texts that were sent
	sent   int      // how many texts were
	fresh  []uint32 // those that the next line needs
	buf    []byte
	out    lineWriter
	err    error // of a part of a line; end tells it
}

// lineWriter takes lines. A long one comes in parts, the last by write.
type lineWriter interface {
	part([]byte) error
	write([]byte) error
}

func newTraceLines(tr *pulsusdb.Trace, tree *tracefacts.Tree, c *tracefacts.Choice) *traceLines {
	unset := func(n int) []int32 {
		out := make([]int32, n)
		for i := range out {
			out[i] = -1
		}
		return out
	}
	return &traceLines{tr: tr, tree: tree, c: c, names: unset(tr.Names()), places: unset(tr.Resources()), texts: unset(tr.Values())}
}

// row is the number of the step at place i of those that are sent, as it was read.
func (l *traceLines) row(i int) int { return int(l.tree.Order[l.c.Sent[i]]) }

// each writes line after line and ends at the first error.
func (l *traceLines) each(out lineWriter) error {
	l.out = out
	for _, part := range []func() error{l.head, l.resources, l.steps, l.path, l.details} {
		if err := part(); err != nil {
			return err
		}
	}
	c := l.tr.Completeness
	if left := l.tr.Len() - len(l.c.Sent); left > 0 {
		c.Truncated = true
		c.Infos = append(c.Infos, strconv.Itoa(left)+" of "+strconv.Itoa(l.tr.Len())+" steps were left out: those that held the request and the upper levels come first")
	}
	b := append(l.buf[:0], `{"t":"end","completeness":`...)
	return l.end(append(appendCompleteness(b, c, -1), '}'))
}

func (l *traceLines) head() error {
	b := append(l.buf[:0], `{"t":"head","trace_id":"`+l.tr.ID+`","start_ns":"`...)
	b = strconv.AppendInt(b, l.tree.Start, 10)
	b = append(b, `","spans":`...)
	b = strconv.AppendInt(b, int64(len(l.c.Sent)), 10)
	b = append(b, `,"total":`...)
	b = strconv.AppendInt(b, int64(l.tr.Len()), 10)
	b = append(b, `,"names":[`...)
	n := int32(0)
	for i := range l.c.Sent {
		if at := l.tr.Name(l.row(i)); l.names[at] < 0 {
			b = l.spill(pulsusdb.AppendJSONString(comma(b, n > 0), l.tr.NameText(at)))
			l.names[at] = n
			n++
		}
	}
	b = append(b, `],"keys":[`...)
	for i := range l.tr.Keys() {
		b = l.spill(pulsusdb.AppendJSONString(comma(b, i > 0), l.tr.Key(uint32(i)))) //nolint:gosec // few
	}
	b = append(b, `],"cut":`...)
	if l.tr.Cut == "" {
		b = append(b, `null}`...)
	} else {
		b = append(b, `"`+l.tr.Cut+`"}`...)
	}
	return l.end(b)
}

// end writes a line, or the rest of one, and keeps its room for the next.
func (l *traceLines) end(b []byte) error {
	l.buf = b
	if l.err != nil {
		return l.err
	}
	return l.out.write(b)
}

// spill writes what there is of a long line and answers what is still to write.
func (l *traceLines) spill(b []byte) []byte {
	if len(b) < lineBytes {
		return b
	}
	l.part(b)
	return b[:0]
}

func (l *traceLines) part(b []byte) {
	if l.err == nil {
		l.err = l.out.part(b)
	}
}

// join appends more to the line b, without a copy when it is long.
func (l *traceLines) join(b, more []byte) []byte {
	if len(b)+len(more) < lineBytes {
		return append(b, more...)
	}
	l.part(b)
	l.part(more)
	return b[:0]
}

func comma(b []byte, more bool) []byte {
	if more {
		return append(b, ',')
	}
	return b
}

// attrs appends attributes and notes which of their texts are new.
func (l *traceLines) attrs(b []byte, attrs []pulsusdb.TraceAttr) []byte {
	b = append(b, '[')
	for i, a := range attrs {
		if l.texts[a.Value] < 0 {
			l.texts[a.Value] = int32(l.sent + len(l.fresh)) //nolint:gosec // far fewer
			l.fresh = append(l.fresh, a.Value)
		}
		b = append(comma(b, i > 0), '[')
		b = strconv.AppendUint(b, uint64(a.Key), 10)
		b = append(b, ',', '"', a.Type, '"', ',')
		b = strconv.AppendInt(b, int64(l.texts[a.Value]), 10)
		b = append(b, ']')
	}
	return append(b, ']')
}

// sendTexts writes the new texts, in as many lines as they need.
func (l *traceLines) sendTexts() error {
	for len(l.fresh) > 0 {
		b := append(l.buf[:0], `{"t":"texts","at":`...)
		b = strconv.AppendInt(b, int64(l.sent), 10)
		b = append(b, `,"v":[`...)
		n := 0
		for ; n < len(l.fresh) && len(b) < lineBytes; n++ {
			b = pulsusdb.AppendJSONString(comma(b, n > 0), l.tr.Value(l.fresh[n]))
		}
		l.sent += n
		l.fresh = l.fresh[n:]
		if err := l.end(append(b, `]}`...)); err != nil {
			return err
		}
	}
	l.fresh = nil
	return nil
}

// resources writes the resources of the steps that are sent, each once.
func (l *traceLines) resources() error {
	var list []byte
	var attrs []pulsusdb.TraceAttr
	at, n := int32(0), int32(0)
	flush := func() error {
		if n == 0 {
			return nil
		}
		if err := l.sendTexts(); err != nil {
			return err
		}
		b := append(l.buf[:0], `{"t":"resource","at":`...)
		b = strconv.AppendInt(b, int64(at), 10)
		b = append(l.join(append(b, `,"attrs":[`...), list), `]}`...)
		at, n, list = at+n, 0, list[:0]
		return l.end(b)
	}
	for i := range l.c.Sent {
		r := l.tr.Resource(l.row(i))
		if r < 0 || l.places[r] >= 0 {
			continue
		}
		l.places[r] = at + n
		attrs = l.tr.ResourceAttrs(r, attrs[:0])
		list = l.attrs(comma(list, n > 0), attrs)
		if n++; len(list) >= lineBytes {
			if err := flush(); err != nil {
				return err
			}
		}
	}
	return flush()
}

// steps writes the tree in columns.
func (l *traceLines) steps() error {
	for from := 0; from < len(l.c.Sent); from += treeSteps {
		to := min(from+treeSteps, len(l.c.Sent))
		b := append(l.buf[:0], `{"t":"tree","at":`...)
		b = strconv.AppendInt(b, int64(from), 10)
		column := func(name string, of func(b []byte, i int) []byte) {
			b = append(b, `,"`+name+`":[`...)
			for i := from; i < to; i++ {
				b = l.spill(of(comma(b, i > from), i))
			}
			b = append(b, ']')
		}
		number := func(of func(i int) int64) func([]byte, int) []byte {
			return func(b []byte, i int) []byte { return strconv.AppendInt(b, of(i), 10) }
		}
		column("span_id", func(b []byte, i int) []byte {
			return append(appendID(append(b, '"'), l.tree.Step(l.c.Sent[i]).ID), '"')
		})
		column("parent", number(func(i int) int64 { return int64(l.c.Parent[i]) }))
		column("end", number(func(i int) int64 { return int64(l.c.End[i]) }))
		column("start", number(func(i int) int64 { start, _ := l.tree.Times(l.c.Sent[i]); return start }))
		column("dur", number(func(i int) int64 { start, end := l.tree.Times(l.c.Sent[i]); return end - start }))
		column("name", number(func(i int) int64 { return int64(l.names[l.tr.Name(l.row(i))]) }))
		column("kind", number(func(i int) int64 { return int64(l.tree.Step(l.c.Sent[i]).Kind) }))
		column("status", number(func(i int) int64 { return int64(l.tree.Step(l.c.Sent[i]).Status) }))
		column("resource", number(func(i int) int64 {
			if r := l.tr.Resource(l.row(i)); r >= 0 {
				return int64(l.places[r])
			}
			return -1
		}))
		column("hidden", number(func(i int) int64 { return int64(l.c.Hidden[i]) }))
		column("flags", number(func(i int) int64 { return int64(l.tree.Step(l.c.Sent[i]).Flags) }))
		if err := l.end(append(b, '}')); err != nil {
			return err
		}
	}
	return nil
}

// path writes who held the request when steps were left out. Of a trace that wasn't read to its end nobody can say it.
func (l *traceLines) path() error {
	if l.c.Path == nil || l.tr.Cut != "" {
		return nil
	}
	b := append(l.buf[:0], `{"t":"path"`...)
	column := func(name string, of func(s tracefacts.Stretch) int64) {
		b = append(b, `,"`+name+`":[`...)
		for i, s := range l.c.Path {
			b = l.spill(strconv.AppendInt(comma(b, i > 0), of(s), 10))
		}
		b = append(b, ']')
	}
	column("span", func(s tracefacts.Stretch) int64 { return int64(s.Step) })
	column("from", func(s tracefacts.Stretch) int64 { return s.From })
	column("to", func(s tracefacts.Stretch) int64 { return s.To })
	column("unsure", func(s tracefacts.Stretch) int64 { return s.Unsure })
	return l.end(append(b, '}'))
}

// details writes what each step has beside its place: attributes, events, links and its message.
func (l *traceLines) details() error {
	var attrs, events, links, messages []byte
	var d pulsusdb.TraceDetail
	from, n := 0, 0
	flush := func() error {
		if n == 0 {
			return nil
		}
		if err := l.sendTexts(); err != nil {
			return err
		}
		b := append(l.buf[:0], `{"t":"detail","at":`...)
		b = strconv.AppendInt(b, int64(from), 10)
		b = l.join(append(b, `,"attrs":[`...), attrs)
		b = l.join(append(b, `],"events":[`...), events)
		b = l.join(append(b, `],"links":[`...), links)
		b = append(l.join(append(b, `],"message":[`...), messages), `]}`...)
		from, n = from+n, 0
		attrs, events, links, messages = attrs[:0], events[:0], links[:0], messages[:0]
		return l.end(b)
	}
	for i := range l.c.Sent {
		l.tr.Detail(l.row(i), &d)
		attrs = l.attrs(comma(attrs, n > 0), d.Attrs)
		events = append(comma(events, n > 0), '[')
		for k, e := range d.Events {
			events = append(comma(events, k > 0), '[')
			if at := e.At - l.tree.Start; e.At == 0 || at >= maxExact || at <= -maxExact {
				events = append(events, `null,`...)
			} else {
				events = append(strconv.AppendInt(events, at, 10), ',')
			}
			events = append(pulsusdb.AppendJSONString(events, l.tr.Value(e.Name)), ',')
			events = append(l.attrs(events, e.Attrs), ']')
		}
		events = append(events, ']')
		links = append(comma(links, n > 0), '[')
		for k, x := range d.Links {
			links = appendID(append(comma(links, k > 0), `["`...), x.High)
			links = appendID(links, x.Low)
			links = append(appendID(append(links, `","`...), x.Step), `"]`...)
		}
		links = append(links, ']')
		messages = pulsusdb.AppendJSONString(comma(messages, n > 0), l.tr.Value(d.Message))
		if n++; n == detailSteps || len(attrs)+len(events)+len(links)+len(messages) >= lineBytes {
			if err := flush(); err != nil {
				return err
			}
		}
	}
	return flush()
}

// appendID appends an id as 16 hex digits.
func appendID(b []byte, id uint64) []byte {
	const digits = "0123456789abcdef"
	for shift := 60; shift >= 0; shift -= 4 {
		b = append(b, digits[id>>shift&15])
	}
	return b
}

// appendErrorLine is the last line of an answer that fails after it has begun.
func appendErrorLine(b []byte, body api.ErrorBody) []byte {
	e, _ := json.Marshal(body) // plain values always marshal
	return append(append(append(b, `{"t":"error","error":`...), e...), '}')
}
