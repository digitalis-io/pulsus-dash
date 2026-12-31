package pulsusdb

import (
	"context"
	"encoding/binary"
	"errors"
	"math"
	"slices"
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
	names   textRoom
	keys    textRoom
	full    bool  // the room for the attributes of steps is used up
	open    int32 // the number of the block that is being read, -1 before its first step

	bare, lostPlaces, nameless, unkeyed, over, shortened, others, unusable, early, endless int // what say tells

	// The step that is being read; used again for each.
	own, events, links, eventAttrs, rec, val []byte
}

// errNoRoom: the room for attributes is used up. errNoKey: that for keys is.
var (
	errNoRoom = errors.New("pulsusdb: no room for attributes")
	errNoKey  = errors.New("pulsusdb: no room for a key")
)

// textRoom is what is used of the room for names or for keys: at most traceTexts bytes of memory, and as many as they are written.
type textRoom struct{ held, written int }

// take uses it for b, which takes held bytes, if there is as much of most.
func (t *textRoom) take(b []byte, held, most int) bool {
	written := len(b) + 3 // quotes and a comma
	for _, c := range b {
		if c == '"' || c == '\\' {
			written++
		} else if c < 0x20 {
			written += 5
		}
	}
	if t.held+held > most || t.written+written > most {
		return false
	}
	t.held, t.written = t.held+held, t.written+written
	return true
}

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
	if err := r.attrRoom(d.cost(b), resource); err != nil {
		return 0, err
	}
	return d.add(b), nil
}

// key is the place of a key. Those of steps leave a part of their room for resources, as with attributes.
func (r *traceReader) key(b []byte, resource bool) (uint32, error) {
	cuts := r.shortened
	b = r.cut(b, maxTraceName)
	if at, ok := r.t.keys.find(b); ok {
		return at, nil
	}
	most := traceTexts
	if !resource {
		most -= most / 16
	}
	before := r.keys
	if !r.keys.take(b, r.t.keys.cost(b), most) {
		r.shortened = cuts // it is left out, which says more
		return 0, errNoKey
	}
	at, err := r.put(&r.t.keys, b, resource)
	if err != nil {
		r.keys = before
	}
	return at, err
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
		named, valued, unkeyed := false, false, false
		keep := func(at *uint32, place uint32, err error) error {
			switch *at = place; {
			case errors.Is(err, errNoRoom):
				full, err = true, nil
			case errors.Is(err, errNoKey):
				unkeyed, err = true, nil
			}
			return err
		}
		key := func(text []byte) error {
			at, err := r.key(text, resource)
			return keep(&a.Key, at, err)
		}
		value := func(text []byte) error {
			at, err := r.put(&r.t.values, text, resource)
			return keep(&a.Value, at, err)
		}
		err := membersOpen(d, func(member string) error {
			switch member {
			case "key":
				named, unkeyed = true, false
				t, err := text(d)
				if err != nil {
					return err
				}
				return key(t)
			case "value":
				if valued = true; unkeyed {
					return skipValue(d)
				}
				var err error
				if a.Type, err = r.value(d); err != nil {
					return err
				}
				return value(r.cut(r.val, maxDataString))
			}
			return skipValue(d)
		})
		if err == nil && !named {
			err = key(nil)
		}
		if err == nil && !valued {
			err = value([]byte("null"))
		}
		if err != nil {
			return err
		}
		if full {
			left()
			return nil
		}
		if unkeyed {
			r.unkeyed++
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

// object reads the next value and calls f with each member if it is an object; anything else is skipped.
func object(d *upstreamDecoder, f func(key string) error) error {
	k, err := d.Next()
	if err != nil {
		return err
	}
	if k != tokObjStart {
		return d.Skip()
	}
	return membersOpen(d, f)
}

// items reads the next value and calls f with the first token of each of its items if it is an array; anything else is skipped.
func items(d *upstreamDecoder, f func(k tokenKind) error) error {
	k, err := d.Next()
	if err != nil {
		return err
	}
	if k != tokArrStart {
		return d.Skip()
	}
	for {
		if k, err = d.Next(); err != nil || k == tokArrEnd {
			return err
		}
		if err := f(k); err != nil {
			return err
		}
	}
}

// value reads an AnyValue into val and answers its type. One that isn't what it says is kept as it was written, as JSON.
func (r *traceReader) value(d *upstreamDecoder) (byte, error) {
	r.val = append(r.val[:0], "null"...)
	typ := byte('x')
	err := object(d, func(key string) error {
		r.val, typ = r.val[:0], 'x'
		switch key {
		case "stringValue":
			k, err := d.Next()
			switch {
			case err != nil:
				return err
			case k == tokString || k == tokNull:
				typ, r.val = 's', append(r.val, d.Bytes()...)
				return nil
			}
			return r.odd(d)
		case "intValue", "doubleValue", "boolValue":
			s, t, ok, err := scalar(d, key)
			switch {
			case err != nil:
				return err
			case !ok:
				return r.odd(d)
			}
			typ, r.val = t, append(r.val, s...)
			return nil
		}
		return r.json(d, key)
	})
	return typ, err
}

// scalar reads a number or a boolean. If the next value is none of its kind it isn't ok, and only the first token of it was read.
func scalar(d *upstreamDecoder, key string) (text string, typ byte, ok bool, _ error) {
	text, name, err := readScalar(d, key)
	if err != nil {
		return "", 'x', false, d.err // which only a body that can't be read on has
	}
	return text, map[string]byte{"int": 'i', "float": 'd', "bool": 'b'}[name], true, nil
}

// odd appends the value whose first token was read as it stands, or null for what has parts.
func (r *traceReader) odd(d *upstreamDecoder) error {
	switch d.kind {
	case tokString:
		r.addText(d.Bytes())
	case tokNumber:
		r.add(d.buf...)
	case tokBool:
		r.add(strconv.AppendBool(nil, d.b)...)
	default:
		r.add([]byte("null")...)
	}
	return d.Skip()
}

// add appends to val while it isn't much longer than what is kept of a value.
func (r *traceReader) add(b ...byte) {
	if len(r.val) <= maxDataString {
		r.val = append(r.val, b...)
	}
}

// addText appends a string.
func (r *traceReader) addText(b []byte) {
	if len(r.val) <= maxDataString {
		r.val = appendJSONString(r.val, enough(b))
	}
}

// enough is what of a string can be seen of a value: with all of it the value is cut before the end.
func enough(b []byte) []byte { return b[:min(len(b), maxDataString+1)] }

// json appends the member key of an AnyValue to val as plain JSON.
func (r *traceReader) json(d *upstreamDecoder, key string) error {
	switch key {
	case "stringValue", "bytesValue":
		k, err := d.Next()
		switch {
		case err != nil:
			return err
		case k == tokString || k == tokNull:
			r.addText(d.Bytes())
			return nil
		}
		return r.odd(d)
	case "intValue", "doubleValue", "boolValue":
		s, _, ok, err := scalar(d, key)
		switch {
		case err != nil:
			return err
		case !ok:
			return r.odd(d)
		}
		if f, bad := strconv.ParseFloat(s, 64); key == "doubleValue" && (bad != nil || math.IsNaN(f) || math.IsInf(f, 0)) {
			s = strconv.Quote(s)
		}
		r.add([]byte(s)...)
		return nil
	case "arrayValue", "kvlistValue":
		open, shut, pairs := byte('['), byte(']'), key == "kvlistValue"
		if pairs {
			open, shut = '{', '}'
		}
		r.add(open)
		n := 0
		err := object(d, func(member string) error {
			if member != "values" {
				return skipValue(d)
			}
			return items(d, func(k tokenKind) error {
				if pairs && k != tokObjStart {
					return d.Skip()
				}
				if n++; n > 1 {
					r.add(',')
				}
				switch {
				case pairs:
					return r.pair(d)
				case k != tokObjStart:
					r.add([]byte("null")...)
					return d.Skip()
				}
				return r.element(d)
			})
		})
		r.add(shut)
		return err
	}
	r.add([]byte("null")...)
	return skipValue(d)
}

// element appends an AnyValue, its '{' read. Of several members the last one counts.
func (r *traceReader) element(d *upstreamDecoder) error {
	from := len(r.val)
	err := membersOpen(d, func(key string) error {
		r.val = r.val[:from]
		return r.json(d, key)
	})
	if len(r.val) == from {
		r.add([]byte("null")...)
	}
	return err
}

// pair appends a {key, value}, its '{' read, whichever of the two comes first. The key goes into val at once: with one open pair
// within the other nothing else is held of any of them.
func (r *traceReader) pair(d *upstreamDecoder) error {
	from, head := len(r.val), 0
	name := func(b []byte) {
		if from > maxDataString {
			return // it is cut before this
		}
		key := append(appendJSONString(nil, enough(b)), ':')
		r.val = slices.Replace(r.val, from, from+head, key...)
		head = len(key)
	}
	err := membersOpen(d, func(member string) error {
		switch member {
		case "key":
			b, err := text(d)
			if err == nil {
				name(b)
			}
			return err
		case "value":
			r.val = r.val[:from+head]
			k, err := d.Next()
			if err != nil {
				return err
			}
			if k != tokObjStart {
				return d.Skip()
			}
			return r.element(d)
		}
		return skipValue(d)
	})
	if head == 0 {
		name(nil)
	}
	if len(r.val) == from+head {
		r.add([]byte("null")...)
	}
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
	other, some, had, timed := false, false, !r.full, true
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
			s.Start, _, err = readTime(d)
		case "endTimeUnixNano":
			s.End, timed, err = readTime(d)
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
			if err := r.fits(r.attrRoom(r.t.details.cost(len(r.rec)), false)); err != nil {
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
	if !timed {
		r.endless++
	} else if s.End != 0 && s.End < s.Start {
		r.early++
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
	n := r.t.names.cost(b)
	if !r.names.take(b, n, traceTexts) {
		r.nameless++
		return 0, nil
	}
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
			at, _, err = readTime(d)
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

// readTime reads the next value, ns since the epoch as text or a number. What is no such time is 0, as one that wasn't set, and
// not ok if something else was there.
func readTime(d *upstreamDecoder) (_ int64, ok bool, _ error) {
	k, err := d.Next()
	if err != nil {
		return 0, false, err
	}
	if k != tokString && k != tokNumber {
		return 0, k == tokNull, d.Skip()
	}
	v, err := strconv.ParseInt(string(d.buf), 10, 64)
	if err != nil || v < 0 {
		return 0, len(d.buf) == 0, nil //nolint:nilerr // a time that says nothing
	}
	return v, true, nil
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
