package pulsusdb

import (
	"context"
	"encoding/binary"
	"errors"
	"math"
	"strconv"

	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// traceReader reads the OTLP JSON of one trace step by step. Nothing waits for the end of a block: a step is kept at
// once, and the resource of its block is added when it comes. All that is kept is counted first (T06-031).
type traceReader struct {
	ctx     context.Context
	t       *Trace
	lim     Limits
	large   func(context.Context) error // asked once
	refused error                       // what it answered
	attrs   int                         // bytes of attributes, events, links and resources; at most lim.TraceAttrs
	names   int                         // bytes of names
	full    bool                        // the room for the attributes of steps is used up
	open    int32                       // the number of the block that is being read, -1 before its first step

	bare, lostPlaces, nameless, over, shortened, others, unusable int // what say tells

	// The step that is being read; used again for each.
	own, events, links, eventAttrs, rec, val []byte
}

// errNoRoom: the room for attributes is used up.
var errNoRoom = errors.New("pulsusdb: no room for attributes")

func newTraceReader(ctx context.Context, id string, q TraceQuery, lim Limits) *traceReader {
	return &traceReader{ctx: ctx, lim: lim, large: q.Large,
		t: &Trace{ID: id, names: newDictionary(""), keys: newDictionary(), values: newDictionary(""), resources: newDictionary()}}
}

// room counts n more bytes, and asks before the trace becomes a large one.
func (r *traceReader) room(n int) error {
	r.t.kept += n
	if r.t.kept <= r.lim.TraceSmall || r.large == nil {
		return nil
	}
	ask := r.large
	r.large = nil
	r.refused = ask(r.ctx)
	return r.refused
}

// attrRoom is room for something of the attributes. Those of steps leave a part for resources, which say more.
func (r *traceReader) attrRoom(n int, resource bool) error {
	most := r.lim.TraceAttrs
	if !resource {
		most -= most / 16
	}
	if r.attrs+n > most {
		return errNoRoom
	}
	r.attrs += n
	return r.room(n)
}

// put is the place of b in d, which it adds if there is room.
func (r *traceReader) put(d *dictionary, b []byte, resource bool) (uint32, error) {
	if at, ok := d.find(b); ok {
		return at, nil
	}
	if err := r.attrRoom(len(b)+textCost, resource); err != nil {
		return 0, err
	}
	return d.add(b), nil
}

// cut is b, or its beginning when it is longer than most.
func (r *traceReader) cut(b []byte, most int) []byte {
	if len(b) <= most {
		return b
	}
	r.shortened++
	return append([]byte(cutUTF8(string(b[:most+1]), most)), "…"...)
}

// text reads the next value, a string or null, whose bytes are valid until the next token.
func text(d *upstreamDecoder) ([]byte, error) {
	k, err := d.Next()
	if err != nil || k == tokNull {
		return nil, err
	}
	if k != tokString {
		return nil, protocolError()
	}
	return d.Bytes(), nil
}

// each reads the next value, null or an array of objects, and calls f within each.
func each(d *upstreamDecoder, f func() error) error {
	k, err := d.Next()
	if err != nil || k == tokNull {
		return err
	}
	if k != tokArrStart {
		return protocolError()
	}
	for {
		switch k, err := d.Next(); {
		case err != nil:
			return err
		case k == tokArrEnd:
			return nil
		case k != tokObjStart:
			return protocolError()
		}
		if err := f(); err != nil {
			return err
		}
	}
}

// skipList skips the next value and says whether it was a list with something in it.
func skipList(d *upstreamDecoder) (bool, error) {
	if k, err := d.Next(); err != nil || k != tokArrStart {
		if err == nil {
			err = d.Skip()
		}
		return false, err
	}
	some := false
	for {
		k, err := d.Next()
		if err != nil || k == tokArrEnd {
			return some, err
		}
		some = true
		if err := d.Skip(); err != nil {
			return some, err
		}
	}
}

// block reads one of `resourceSpans`, its '{' read. Its resource may come before or after its steps.
func (r *traceReader) block(d *upstreamDecoder) error {
	r.open = -1
	resource := int32(-1)
	return membersOpen(d, func(key string) error {
		switch key {
		case "resource":
			at, err := r.resource(d)
			if err != nil {
				return err
			}
			if resource = at; r.open >= 0 {
				r.t.blocks[r.open] = at
			}
			return nil
		case "scopeSpans":
			return each(d, func() error {
				return membersOpen(d, func(key string) error {
					if key != "spans" { // attributes of the instrumentation scope aren't those of a step
						return skipValue(d)
					}
					return each(d, func() error { return r.step(d, resource) })
				})
			})
		}
		return skipValue(d)
	})
}

// resource reads a resource and answers its place, -1 for null.
func (r *traceReader) resource(d *upstreamDecoder) (int32, error) {
	there := false
	n := 0
	r.own = r.own[:0]
	k, err := d.Next()
	if err != nil || k == tokNull {
		return -1, err
	}
	if k != tokObjStart {
		return -1, protocolError()
	}
	err = membersOpen(d, func(key string) error {
		if key != "attributes" || there {
			return skipValue(d)
		}
		there = true
		var err error
		r.own, n, err = r.list(d, r.own, true)
		return err
	})
	if err != nil {
		return -1, err
	}
	r.rec = append(binary.AppendUvarint(r.rec[:0], uint64(n)), r.own...) //nolint:gosec // a length
	at, err := r.put(&r.t.resources, r.rec, true)
	if errors.Is(err, errNoRoom) {
		r.lostPlaces++
		return -1, nil
	}
	return int32(at), err //nolint:gosec // far fewer
}

// list reads attributes and appends them to b as they are kept; n is how many. Those for which there is no room are left
// out: of a resource alone, of a step it ends with errNoRoom after the whole list was read.
func (r *traceReader) list(d *upstreamDecoder, b []byte, resource bool) (_ []byte, n int, err error) {
	full := false
	left := func() {
		if resource || !full { // else the step is counted, which loses all
			r.over++
		}
	}
	err = each(d, func() error {
		if n >= MaxTraceAttrs || full {
			left()
			return d.Skip()
		}
		a := TraceAttr{Type: 'x'}
		named, valued := false, false
		keep := func(at *uint32, in *dictionary, text []byte) error {
			var err error
			if *at, err = r.put(in, text, resource); errors.Is(err, errNoRoom) {
				full, err = true, nil
			}
			return err
		}
		err := membersOpen(d, func(key string) error {
			switch key {
			case "key":
				named = true
				t, err := text(d)
				if err != nil {
					return err
				}
				return keep(&a.Key, &r.t.keys, r.cut(t, maxTraceName))
			case "value":
				valued = true
				var err error
				if a.Type, err = r.value(d); err != nil {
					return err
				}
				return keep(&a.Value, &r.t.values, r.cut(r.val, maxDataString))
			}
			return skipValue(d)
		})
		if err == nil && !named {
			err = keep(&a.Key, &r.t.keys, nil)
		}
		if err == nil && !valued {
			err = keep(&a.Value, &r.t.values, []byte("null"))
		}
		if err != nil {
			return err
		}
		if full {
			left()
			return nil
		}
		n++
		b = appendAttr(b, a)
		return nil
	})
	if err == nil && full && !resource {
		err = errNoRoom
	}
	return b, n, err
}

// value reads an AnyValue into val and answers its type.
func (r *traceReader) value(d *upstreamDecoder) (byte, error) {
	r.val = append(r.val[:0], "null"...)
	typ := byte('x')
	err := objectOrNull(d, func(key string) error {
		r.val = r.val[:0]
		var err error
		switch key {
		case "stringValue":
			typ = 's'
			var b []byte
			b, err = text(d)
			r.val = append(r.val, b...)
		case "intValue", "doubleValue", "boolValue":
			var s, t string
			s, t, err = readScalar(d, key)
			r.val = append(r.val, s...)
			typ = map[string]byte{"int": 'i', "float": 'd', "bool": 'b'}[t]
		default:
			typ = 'x'
			err = r.json(d, key)
		}
		return err
	})
	return typ, err
}

// add appends to val while it isn't much longer than what is kept of a value.
func (r *traceReader) add(b ...byte) {
	if len(r.val) <= maxDataString {
		r.val = append(r.val, b...)
	}
}

// json appends the member key of an AnyValue to val as plain JSON.
func (r *traceReader) json(d *upstreamDecoder, key string) error {
	switch key {
	case "stringValue", "bytesValue":
		b, err := text(d)
		r.add(appendJSONString(nil, b)...)
		return err
	case "intValue", "doubleValue", "boolValue":
		s, _, err := readScalar(d, key)
		if f, bad := strconv.ParseFloat(s, 64); key == "doubleValue" && (bad != nil || math.IsNaN(f) || math.IsInf(f, 0)) {
			s = strconv.Quote(s)
		}
		r.add([]byte(s)...)
		return err
	case "arrayValue", "kvlistValue":
		open, shut := byte('['), byte(']')
		if key == "kvlistValue" {
			open, shut = '{', '}'
		}
		r.add(open)
		n := 0
		err := objectOrNull(d, func(member string) error {
			if member != "values" {
				return skipValue(d)
			}
			return each(d, func() error {
				if n++; n > 1 {
					r.add(',')
				}
				if key == "arrayValue" {
					return r.element(d)
				}
				return r.pair(d)
			})
		})
		r.add(shut)
		return err
	}
	r.add([]byte("null")...)
	return skipValue(d)
}

// element appends an AnyValue, its '{' read.
func (r *traceReader) element(d *upstreamDecoder) error {
	from := len(r.val)
	err := membersOpen(d, func(key string) error { return r.json(d, key) })
	if len(r.val) == from {
		r.add([]byte("null")...)
	}
	return err
}

// pair appends a {key, value}, its '{' read, whichever of the two comes first.
func (r *traceReader) pair(d *upstreamDecoder) error {
	from := len(r.val)
	name := []byte(`"":`)
	err := membersOpen(d, func(key string) error {
		switch key {
		case "key":
			b, err := text(d)
			name = append(appendJSONString(nil, b), ':')
			return err
		case "value":
			switch k, err := d.Next(); {
			case err != nil:
				return err
			case k == tokNull:
				return nil
			case k != tokObjStart:
				return protocolError()
			}
			return r.element(d)
		}
		return skipValue(d)
	})
	if from > maxDataString {
		return err // it is cut before this
	}
	if len(r.val) == from {
		r.add([]byte("null")...)
	}
	tail := append(name, r.val[from:]...)
	r.val = append(r.val[:from], tail...)
	return err
}

// step reads one step, its '{' read, and keeps it when all of it is there.
func (r *traceReader) step(d *upstreamDecoder, resource int32) error {
	if r.t.n >= r.lim.TraceSpans {
		r.t.Cut = CutSpans
		return errEnough
	}
	var s traceRow
	r.own, r.events, r.links = r.own[:0], r.events[:0], r.links[:0]
	attrs, events, links, message := 0, 0, 0, uint32(0)
	other, some, had := false, false, !r.full
	skip := func() error {
		any, err := skipList(d)
		some = some || any
		return err
	}
	err := membersOpen(d, func(key string) error {
		var err error
		switch key {
		case "traceId":
			var b []byte
			if b, err = text(d); err == nil && len(b) > 0 && string(b) != r.t.ID {
				id, ok := traceID(string(b))
				other = !ok || id != r.t.ID
			}
		case "spanId":
			var b []byte
			if b, err = text(d); err == nil {
				s.ID, _ = hexID(b)
			}
		case "parentSpanId":
			var b []byte
			if b, err = text(d); err == nil && len(b) > 0 {
				var ok bool
				if s.Parent, ok = hexID(b); !ok {
					s.Flags |= tracefacts.Orphan
				}
			}
		case "name":
			var b []byte
			if b, err = text(d); err == nil {
				s.name, err = r.name(b)
			}
		case "kind":
			s.Kind, err = readEnum(d, spanKinds, 5)
		case "startTimeUnixNano":
			s.Start, err = readTime(d)
		case "endTimeUnixNano":
			s.End, err = readTime(d)
		case "attributes":
			if r.full {
				return skip()
			}
			r.own, attrs, err = r.list(d, r.own[:0], false)
			err = r.fits(err)
		case "events":
			if r.full {
				return skip()
			}
			r.events, events = r.events[:0], 0
			err = each(d, func() error {
				if events >= MaxTraceEvents {
					r.over++
					return d.Skip()
				}
				events++
				return r.event(d)
			})
		case "links":
			if r.full {
				return skip()
			}
			r.links, links = r.links[:0], 0
			err = each(d, func() error {
				if links >= MaxTraceLinks {
					r.over++
					return d.Skip()
				}
				ok, err := r.link(d)
				if ok {
					links++
				} else if err == nil {
					r.over++
				}
				return err
			})
		case "status":
			err = objectOrNull(d, func(key string) error {
				switch key {
				case "code":
					var err error
					s.Status, err = readEnum(d, statusCodes, 2)
					return err
				case "message":
					b, err := text(d)
					if err != nil || len(b) == 0 {
						return err
					}
					if r.full {
						some = true
						return nil
					}
					message, err = r.put(&r.t.values, r.cut(b, maxDataString), false)
					return r.fits(err)
				}
				return skipValue(d)
			})
		default:
			err = skipValue(d)
		}
		return err
	})
	switch {
	case err != nil:
		return err
	case other:
		r.others++
		return nil
	case s.ID == 0 || s.Start == 0:
		r.unusable++
		return nil
	}
	if attrs+events+links > 0 || message > 0 {
		some = true
		r.rec = append(binary.AppendUvarint(r.rec[:0], uint64(attrs)), r.own...) //nolint:gosec // lengths
		r.rec = append(binary.AppendUvarint(r.rec, uint64(events)), r.events...) //nolint:gosec // as above
		r.rec = append(binary.AppendUvarint(r.rec, uint64(links)), r.links...)   //nolint:gosec // as above
		r.rec = binary.AppendUvarint(r.rec, uint64(message))
		if !r.full {
			if err := r.fits(r.attrRoom(len(r.rec)+binary.MaxVarintLen32, false)); err != nil {
				return err
			}
		}
	}
	if err := r.room(stepCost); err != nil {
		return err
	}
	if r.full {
		if some || had { // the room ended with this step, or before one that had something
			r.bare++
		}
	} else if some {
		s.detail = r.t.details.put(r.rec)
	}
	if r.open < 0 {
		r.open = int32(len(r.t.blocks)) //nolint:gosec // at most as many as steps
		r.t.blocks = append(r.t.blocks, resource)
	}
	s.block = r.open
	if r.t.n%rowsPiece == 0 {
		r.t.rows = append(r.t.rows, new([rowsPiece]traceRow))
	}
	r.t.n++
	*r.t.row(r.t.n - 1) = s
	return nil
}

// fits takes errNoRoom, after which no more is kept of the attributes of this step and those that follow. The step is read on: only what
// has read its value to the end may pass it here.
func (r *traceReader) fits(err error) error {
	if errors.Is(err, errNoRoom) {
		r.full = true
		return nil
	}
	return err
}

// name is the place of a name; 0, the blank one, when there is no more room.
func (r *traceReader) name(b []byte) (uint32, error) {
	b = r.cut(b, maxTraceName)
	if at, ok := r.t.names.find(b); ok {
		return at, nil
	}
	n := len(b) + textCost
	if r.names+n > traceNames {
		r.nameless++
		return 0, nil
	}
	r.names += n
	if err := r.room(n); err != nil {
		return 0, err
	}
	return r.t.names.add(b), nil
}

// event reads an event, its '{' read, and appends it to events.
func (r *traceReader) event(d *upstreamDecoder) error {
	at, name, n := int64(0), uint32(0), 0
	r.eventAttrs = r.eventAttrs[:0]
	err := membersOpen(d, func(key string) error {
		var err error
		switch key {
		case "timeUnixNano":
			at, err = readTime(d)
		case "name":
			var b []byte
			if b, err = text(d); err == nil {
				name, err = r.put(&r.t.values, r.cut(b, maxTraceName), false)
				err = r.fits(err)
			}
		case "attributes":
			r.eventAttrs, n, err = r.list(d, r.eventAttrs[:0], false)
			err = r.fits(err)
		default:
			err = skipValue(d)
		}
		return err
	})
	r.events = binary.AppendUvarint(binary.AppendUvarint(r.events, uint64(at)), uint64(name)) //nolint:gosec // not negative
	r.events = append(binary.AppendUvarint(r.events, uint64(n)), r.eventAttrs...)             //nolint:gosec // as above
	return err
}

// link reads a link, its '{' read, and appends it to links; false when it names nothing.
func (r *traceReader) link(d *upstreamDecoder) (bool, error) {
	var l TraceLink
	err := membersOpen(d, func(key string) error {
		if key != "traceId" && key != "spanId" {
			return skipValue(d)
		}
		b, err := text(d)
		if err != nil {
			return err
		}
		if key == "spanId" {
			l.Step, _ = hexID(b)
		} else if len(b) == 16 || len(b) == 32 {
			var ok, both bool
			l.Low, ok = hexID(b[len(b)-16:])
			if both = len(b) == 16; !both {
				l.High, both = hexID(b[:16])
			}
			if !ok || !both {
				l.High, l.Low = 0, 0
			}
		}
		return nil
	})
	if err != nil || l.Step == 0 || l.High|l.Low == 0 {
		return false, err
	}
	for _, v := range []uint64{l.High, l.Low, l.Step} {
		r.links = binary.AppendUvarint(r.links, v)
	}
	return true, nil
}

// hexID is an id of 16 hex digits.
func hexID(b []byte) (uint64, bool) {
	if len(b) != 16 {
		return 0, false
	}
	v := uint64(0)
	for _, c := range b {
		switch {
		case c >= '0' && c <= '9':
			c -= '0'
		case c >= 'a' && c <= 'f':
			c -= 'a' - 10
		case c >= 'A' && c <= 'F':
			c -= 'A' - 10
		default:
			return 0, false
		}
		v = v<<4 | uint64(c)
	}
	return v, true
}

// readTime reads the next value, ns since the epoch as text or a number. What is no such time is 0, as one that wasn't set.
func readTime(d *upstreamDecoder) (int64, error) {
	k, err := d.Next()
	if err != nil {
		return 0, err
	}
	if k != tokString && k != tokNumber {
		return 0, d.Skip()
	}
	v, err := strconv.ParseInt(string(d.buf), 10, 64)
	if err != nil || v < 0 {
		return 0, nil //nolint:nilerr // a time that says nothing
	}
	return v, nil
}

// The kinds and states of a step by their names in JSON.
var (
	spanKinds = map[string]uint8{"SPAN_KIND_INTERNAL": tracefacts.Internal, "SPAN_KIND_SERVER": tracefacts.Server, "SPAN_KIND_CLIENT": tracefacts.Client,
		"SPAN_KIND_PRODUCER": tracefacts.Producer, "SPAN_KIND_CONSUMER": tracefacts.Consumer}
	statusCodes = map[string]uint8{"STATUS_CODE_OK": 1, "STATUS_CODE_ERROR": 2}
)

// readEnum reads an enum by its name or its number, at most most; anything else is 0.
func readEnum(d *upstreamDecoder, names map[string]uint8, most uint8) (uint8, error) {
	k, err := d.Next()
	if err != nil {
		return 0, err
	}
	switch k {
	case tokString:
		return names[string(d.buf)], nil
	case tokNumber:
		if len(d.buf) == 1 && d.buf[0]-'0' <= most {
			return d.buf[0] - '0', nil
		}
		return 0, nil
	}
	return 0, d.Skip()
}
