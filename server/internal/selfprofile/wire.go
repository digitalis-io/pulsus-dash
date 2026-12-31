package selfprofile

import (
	"bytes"
	"cmp"
	"compress/gzip"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"path"
	"slices"
	"strings"
)

// What a source takes of one profile, and what is read of the runtime's own.
const (
	maxSamples = 16_000
	maxEncoded = 4 << 20
	maxRaw     = 32 << 20
)

// restName is the call that stands for the stacks that were left out.
const restName = "other"

type valueType struct{ typ, unit string }

type function struct {
	name, file string
	start      int64
}

type line struct {
	fn *function
	no int64
}

// location is a place in the code; several lines are calls that the compiler wrote into one another.
type location struct {
	addr  uint64
	lines []line
}

type sample struct {
	stack  []*location // the innermost first
	values []int64
}

// profile is what this package keeps of a pprof profile. The labels of a sample, the memory map with the program's
// path and the build's id aren't kept.
type profile struct {
	types      []valueType
	samples    []*sample // one for each stack
	periodType valueType
	period     int64
	timeNanos  int64
	duration   int64
}

var errBroken = errors.New("the profile can't be read")

// field is one field of a protobuf message: num for a varint, data for bytes.
type field struct {
	no   int
	num  uint64
	data []byte
	raw  bool // data is set
}

// fields calls f for each field of the message b.
func fields(b []byte, f func(field) error) error {
	for len(b) > 0 {
		key, n := binary.Uvarint(b)
		if n <= 0 || key>>3 == 0 || key>>3 > 1<<20 {
			return errBroken
		}
		b = b[n:]
		x := field{no: int(key >> 3)} //nolint:gosec // at most 1<<20
		switch key & 7 {
		case 0:
			if x.num, n = binary.Uvarint(b); n <= 0 {
				return errBroken
			}
			b = b[n:]
		case 1, 5:
			size := 8
			if key&7 == 5 {
				size = 4
			}
			if len(b) < size {
				return errBroken
			}
			b = b[size:]
			continue
		case 2:
			size, n := binary.Uvarint(b)
			if n <= 0 || size > uint64(len(b)-n) { //nolint:gosec // n <= len(b)
				return errBroken
			}
			end := n + int(size) //nolint:gosec // at most len(b)
			x.data, x.raw, b = b[n:end], true, b[end:]
		default:
			return errBroken
		}
		if err := f(x); err != nil {
			return err
		}
	}
	return nil
}

// numbers appends the numbers of a repeated field, packed or not.
func numbers(to []uint64, x field) ([]uint64, error) {
	if !x.raw {
		return append(to, x.num), nil
	}
	for b := x.data; len(b) > 0; {
		v, n := binary.Uvarint(b)
		if n <= 0 {
			return nil, errBroken
		}
		to, b = append(to, v), b[n:]
	}
	return to, nil
}

// decode reads a pprof profile as the runtime writes it, gzipped.
func decode(zipped []byte) (*profile, error) {
	z, err := gzip.NewReader(bytes.NewReader(zipped))
	if err != nil {
		return nil, errBroken
	}
	b, err := io.ReadAll(io.LimitReader(z, maxRaw+1))
	if err != nil {
		return nil, errBroken
	}
	if len(b) > maxRaw {
		return nil, fmt.Errorf("the profile is larger than %d MiB", maxRaw>>20)
	}
	return parse(b)
}

func parse(b []byte) (*profile, error) {
	// The strings come last, so the messages are kept until all are there.
	var types, samples, locs, funcs [][]byte
	var texts []string
	var periodType []byte
	p := &profile{}
	err := fields(b, func(x field) error {
		switch {
		case x.no == 1 && x.raw:
			types = append(types, x.data)
		case x.no == 2 && x.raw:
			samples = append(samples, x.data)
		case x.no == 4 && x.raw:
			locs = append(locs, x.data)
		case x.no == 5 && x.raw:
			funcs = append(funcs, x.data)
		case x.no == 6 && x.raw:
			texts = append(texts, string(x.data))
		case x.no == 9:
			p.timeNanos = int64(x.num) //nolint:gosec // an int64 on the wire
		case x.no == 10:
			p.duration = int64(x.num) //nolint:gosec // an int64 on the wire
		case x.no == 11 && x.raw:
			periodType = x.data
		case x.no == 12:
			p.period = int64(x.num) //nolint:gosec // an int64 on the wire
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	text := func(i uint64) (string, error) {
		if i >= uint64(len(texts)) {
			return "", errBroken
		}
		return texts[i], nil
	}
	valueTypeOf := func(b []byte) (v valueType, err error) {
		err = fields(b, func(x field) (err error) {
			switch x.no {
			case 1:
				v.typ, err = text(x.num)
			case 2:
				v.unit, err = text(x.num)
			}
			return err
		})
		return v, err
	}
	for _, t := range types {
		v, err := valueTypeOf(t)
		if err != nil {
			return nil, err
		}
		p.types = append(p.types, v)
	}
	if p.periodType, err = valueTypeOf(periodType); err != nil {
		return nil, err
	}
	functions := make(map[uint64]*function, len(funcs))
	for _, m := range funcs {
		var id uint64
		f := &function{}
		if err := fields(m, func(x field) (err error) {
			switch x.no {
			case 1:
				id = x.num
			case 2:
				f.name, err = text(x.num)
			case 4:
				f.file, err = text(x.num)
				f.file = shortFile(f.file)
			case 5:
				f.start = int64(x.num) //nolint:gosec // an int64 on the wire
			}
			return err
		}); err != nil {
			return nil, err
		}
		functions[id] = f
	}
	locations := make(map[uint64]*location, len(locs))
	for _, m := range locs {
		var id uint64
		l := &location{}
		if err := fields(m, func(x field) error {
			switch {
			case x.no == 1:
				id = x.num
			case x.no == 3:
				l.addr = x.num
			case x.no == 4 && x.raw:
				var ln line
				if err := fields(x.data, func(y field) error {
					switch y.no {
					case 1:
						ln.fn = functions[y.num]
					case 2:
						ln.no = int64(y.num) //nolint:gosec // an int64 on the wire
					}
					return nil
				}); err != nil {
					return err
				}
				if ln.fn == nil {
					return errBroken
				}
				l.lines = append(l.lines, ln)
			}
			return nil
		}); err != nil {
			return nil, err
		}
		locations[id] = l
	}
	return p, p.readSamples(samples, locations)
}

// readSamples adds the samples up, one for each stack: what they were labelled with is dropped.
func (p *profile) readSamples(samples [][]byte, locations map[uint64]*location) error {
	byStack := make(map[string]*sample, len(samples))
	for _, m := range samples {
		var ids, values []uint64
		if err := fields(m, func(x field) (err error) {
			switch x.no {
			case 1:
				ids, err = numbers(ids, x)
			case 2:
				values, err = numbers(values, x)
			}
			return err
		}); err != nil {
			return err
		}
		if len(values) != len(p.types) {
			return errBroken
		}
		s := &sample{stack: make([]*location, len(ids)), values: make([]int64, len(values))}
		for i, id := range ids {
			if s.stack[i] = locations[id]; s.stack[i] == nil {
				return errBroken
			}
		}
		k := s.key()
		if old := byStack[k]; old != nil {
			s = old
		} else {
			byStack[k] = s
			p.samples = append(p.samples, s)
		}
		for i, v := range values {
			s.values[i] += int64(v) //nolint:gosec // an int64 on the wire
		}
	}
	return nil
}

// key is the same for a stack in each profile of one process.
func (s *sample) key() string {
	b := make([]byte, 0, 8*len(s.stack))
	for _, l := range s.stack {
		b = binary.LittleEndian.AppendUint64(b, l.addr)
		if l.addr == 0 && len(l.lines) > 0 {
			b = append(b, l.lines[0].fn.name...)
		}
	}
	return string(b)
}

// shortFile leaves the place of a build out of a file's name.
func shortFile(f string) string {
	f = strings.ReplaceAll(f, `\`, "/")
	if strings.HasPrefix(f, "/") || len(f) > 1 && f[1] == ':' {
		return path.Base(f)
	}
	return f
}

// totals are the values by stack of a profile that counts from the start of the process.
type totals map[string][]int64

func (p *profile) totals() totals {
	t := make(totals, len(p.samples))
	for _, s := range p.samples {
		t[s.key()] = slices.Clone(s.values)
	}
	return t
}

// since takes away what was there before, in the columns that grow marks, and drops stacks with nothing left.
func (p *profile) since(before totals, grow func(valueType) bool) {
	for _, s := range p.samples {
		old, ok := before[s.key()]
		if !ok {
			continue
		}
		for i := range s.values {
			if grow(p.types[i]) && i < len(old) {
				s.values[i] = max(0, s.values[i]-old[i])
			}
		}
	}
	p.samples = slices.DeleteFunc(p.samples, func(s *sample) bool {
		return !slices.ContainsFunc(s.values, func(v int64) bool { return v != 0 })
	})
}

// cut keeps the n largest stacks, by the last kind of value, and adds the others up as one call named "other".
func (p *profile) cut(n int) {
	if len(p.samples) <= n || n < 1 {
		return
	}
	slices.SortStableFunc(p.samples, func(a, b *sample) int {
		for i := len(p.types) - 1; i >= 0; i-- {
			if c := cmp.Compare(b.values[i], a.values[i]); c != 0 {
				return c
			}
		}
		return 0
	})
	rest := &sample{values: make([]int64, len(p.types)), stack: []*location{{lines: []line{{fn: &function{name: restName}}}}}}
	for _, s := range p.samples[n-1:] {
		for i, v := range s.values {
			rest.values[i] += v
		}
	}
	p.samples = append(p.samples[:n-1:n-1], rest)
}

// encode is p within what a source takes: at most maxSamples stacks and maxEncoded bytes before it is zipped.
func (p *profile) encode() ([]byte, error) {
	p.cut(maxSamples)
	b := p.marshal()
	for len(b) > maxEncoded && len(p.samples) > 1 {
		p.cut(len(p.samples) / 2)
		b = p.marshal()
	}
	var out bytes.Buffer
	z, err := gzip.NewWriterLevel(&out, gzip.BestSpeed)
	if err != nil {
		return nil, err
	}
	if _, err := z.Write(b); err != nil {
		return nil, err
	}
	if err := z.Close(); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

func putNum(b []byte, no int, v uint64) []byte {
	if v == 0 {
		return b
	}
	return binary.AppendUvarint(binary.AppendUvarint(b, uint64(no)<<3), v) //nolint:gosec // a field's number
}

func putInt(b []byte, no int, v int64) []byte { return putNum(b, no, uint64(v)) } //nolint:gosec // as the wire has it

func putBytes[T string | []byte](b []byte, no int, v T) []byte {
	b = binary.AppendUvarint(b, uint64(no)<<3|2) //nolint:gosec // a field's number
	return append(binary.AppendUvarint(b, uint64(len(v))), v...)
}

func (p *profile) marshal() []byte {
	texts, index := []string{""}, map[string]uint64{"": 0}
	text := func(s string) uint64 {
		i, ok := index[s]
		if !ok {
			i = uint64(len(texts))
			texts, index[s] = append(texts, s), i
		}
		return i
	}
	typeOf := func(v valueType) []byte { return putNum(putNum(nil, 1, text(v.typ)), 2, text(v.unit)) }
	var out, m, sub []byte
	for _, t := range p.types {
		out = putBytes(out, 1, typeOf(t))
	}
	locs, funcs := map[*location]uint64{}, map[*function]uint64{}
	var locOrder []*location
	var funcOrder []*function
	for _, s := range p.samples {
		m, sub = m[:0], sub[:0]
		for _, l := range s.stack {
			id, ok := locs[l]
			if !ok {
				locOrder = append(locOrder, l)
				id = uint64(len(locOrder))
				locs[l] = id
			}
			sub = binary.AppendUvarint(sub, id)
		}
		m = putBytes(m, 1, sub)
		sub = sub[:0]
		for _, v := range s.values {
			sub = binary.AppendUvarint(sub, uint64(v)) //nolint:gosec // as the wire has it
		}
		out = putBytes(out, 2, putBytes(m, 2, sub))
	}
	// One mapping that says that the names are known, and nothing of the machine.
	m = putNum(putNum(m[:0], 1, 1), 5, text(Service))
	for no := 7; no <= 10; no++ {
		m = putNum(m, no, 1)
	}
	out = putBytes(out, 3, m)
	for i, l := range locOrder {
		m = putNum(putNum(putNum(m[:0], 1, uint64(i)+1), 2, 1), 3, l.addr) //nolint:gosec // i >= 0
		for _, ln := range l.lines {
			id, ok := funcs[ln.fn]
			if !ok {
				funcOrder = append(funcOrder, ln.fn)
				id = uint64(len(funcOrder))
				funcs[ln.fn] = id
			}
			m = putBytes(m, 4, putInt(putNum(nil, 1, id), 2, ln.no))
		}
		out = putBytes(out, 4, m)
	}
	for i, f := range funcOrder {
		n := text(f.name)
		m = putNum(putNum(putNum(m[:0], 1, uint64(i)+1), 2, n), 3, n) //nolint:gosec // i >= 0
		out = putBytes(out, 5, putInt(putNum(m, 4, text(f.file)), 5, f.start))
	}
	period := typeOf(p.periodType)
	for _, t := range texts {
		out = putBytes(out, 6, t)
	}
	out = putInt(putInt(out, 9, p.timeNanos), 10, p.duration)
	return putInt(putBytes(out, 11, period), 12, p.period)
}
