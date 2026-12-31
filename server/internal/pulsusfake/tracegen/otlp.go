package tracegen

import (
	"bufio"
	"encoding/json"
	"io"
	"strconv"
)

// blockSpans is the most steps of one block of a trace that is made while it is written.
const blockSpans = 1000

// WriteOTLP writes t as the source answers a trace: JSON of `resourceSpans`, a block for each resource, each
// with its resource first. A resource whose steps don't stand together has several blocks.
func WriteOTLP(w io.Writer, t Trace) error {
	b := bufio.NewWriterSize(w, 1<<16)
	_, _ = b.WriteString(`{"resourceSpans":[`)
	var res *Resource
	n := 0
	for sp := range t.Spans {
		if n == 0 || sp.Res != res || n%blockSpans == 0 {
			if n > 0 {
				_, _ = b.WriteString(`]}]},`)
			}
			res = sp.Res
			_, _ = b.WriteString(`{"resource":{"attributes":`)
			var of []Attr
			if res != nil {
				of = res.Attrs
			}
			writeAttrs(b, of)
			_, _ = b.WriteString(`},"scopeSpans":[{"scope":{"name":"","version":"","attributes":[]},"spans":[`)
		} else {
			_ = b.WriteByte(',')
		}
		writeSpan(b, t.ID, sp)
		if b.Flush() != nil { // nobody reads any more
			break
		}
		n++
	}
	if n > 0 {
		_, _ = b.WriteString(`]}]}`)
	}
	_, _ = b.WriteString(`]}`)
	return b.Flush() // the first failure of any write above
}

func writeSpan(b *bufio.Writer, trace string, sp *Span) {
	str := func(key, v string) {
		_, _ = b.WriteString(`"` + key + `":`)
		writeText(b, v)
		_ = b.WriteByte(',')
	}
	_ = b.WriteByte('{')
	str("traceId", trace)
	str("spanId", sp.ID)
	str("traceState", "")
	str("parentSpanId", sp.Parent)
	str("name", sp.Name)
	_, _ = b.WriteString(`"flags":257,"kind":` + strconv.Itoa(sp.Kind) + `,`)
	str("startTimeUnixNano", strconv.FormatInt(sp.Start, 10))
	str("endTimeUnixNano", strconv.FormatInt(sp.End, 10))
	_, _ = b.WriteString(`"attributes":`)
	writeAttrs(b, sp.Attrs)
	_, _ = b.WriteString(`,"droppedAttributesCount":0,"events":[`)
	for i, e := range sp.Events {
		if i > 0 {
			_ = b.WriteByte(',')
		}
		_ = b.WriteByte('{')
		str("timeUnixNano", strconv.FormatInt(e.At, 10))
		str("name", e.Name)
		_, _ = b.WriteString(`"attributes":`)
		writeAttrs(b, e.Attrs)
		_ = b.WriteByte('}')
	}
	_, _ = b.WriteString(`],"droppedEventsCount":0,"links":[`)
	for i, l := range sp.Links {
		if i > 0 {
			_ = b.WriteByte(',')
		}
		_ = b.WriteByte('{')
		str("traceId", l.Trace)
		str("spanId", l.Span)
		_, _ = b.WriteString(`"traceState":"","attributes":[]}`)
	}
	_, _ = b.WriteString(`],"droppedLinksCount":0,"status":{"message":`)
	writeText(b, sp.Message)
	_, _ = b.WriteString(`,"code":` + strconv.Itoa(sp.Status) + `}}`)
}

func writeAttrs(b *bufio.Writer, attrs []Attr) {
	_ = b.WriteByte('[')
	for i, a := range attrs {
		if i > 0 {
			_ = b.WriteByte(',')
		}
		_, _ = b.WriteString(`{"key":`)
		writeText(b, a.Key)
		_, _ = b.WriteString(`,"value":`)
		v, _ := json.Marshal(anyValue(a.Value)) // plain values always marshal
		_, _ = b.Write(v)
		_ = b.WriteByte('}')
	}
	_ = b.WriteByte(']')
}

func writeText(b *bufio.Writer, s string) {
	v, _ := json.Marshal(s) // a string always marshals
	_, _ = b.Write(v)
}

// anyValue is v as an OTLP AnyValue in JSON: whole numbers are text.
func anyValue(v any) map[string]any {
	switch v := v.(type) {
	case int64:
		return map[string]any{"intValue": strconv.FormatInt(v, 10)}
	case float64:
		return map[string]any{"doubleValue": v}
	case bool:
		return map[string]any{"boolValue": v}
	case string:
		return map[string]any{"stringValue": v}
	}
	return map[string]any{}
}
