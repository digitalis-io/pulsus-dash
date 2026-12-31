package pulsusdb

import (
	"bytes"
	"encoding/binary"
	"hash/maphash"
	"slices"
)

// How a trace is held while it is read and written (T06-031). Everything is in pieces that are never copied when more is
// added, and without a pointer for each string, so what is counted is what is held.

// arena keeps pieces of bytes. Their references are never 0.
type arena struct{ pieces [][]byte }

const (
	firstPiece = 4 << 10
	mostPiece  = 1 << 20
)

func (a *arena) put(b []byte) uint64 {
	var head [binary.MaxVarintLen32]byte
	n := binary.PutUvarint(head[:], uint64(len(b)))
	last := len(a.pieces) - 1
	if last < 0 || cap(a.pieces[last])-len(a.pieces[last]) < n+len(b) {
		size := firstPiece
		if last >= 0 {
			size = min(2*cap(a.pieces[last]), mostPiece)
		}
		a.pieces = append(a.pieces, make([]byte, 0, max(size, n+len(b))))
		last++
	}
	at := len(a.pieces[last])
	a.pieces[last] = append(append(a.pieces[last], head[:n]...), b...)
	return uint64(last+1)<<32 | uint64(at) //nolint:gosec // neither is negative
}

func (a *arena) get(ref uint64) []byte {
	b := a.pieces[ref>>32-1][ref&(1<<32-1):]
	n, k := binary.Uvarint(b)
	return b[k : k+int(n)] //nolint:gosec // a length that put wrote
}

// textCost is what a text costs beside its bytes: its reference and its places in the table, while they grow.
const textCost = 40

// dictionary keeps each text once and knows it by its place.
type dictionary struct {
	seed  maphash.Seed
	texts arena
	refs  []uint64
	table []uint32 // the place and one, 0 for free; at most three quarters are taken
}

func newDictionary(first ...string) dictionary {
	d := dictionary{seed: maphash.MakeSeed(), table: make([]uint32, 64)}
	for _, s := range first {
		d.add([]byte(s))
	}
	return d
}

func (d *dictionary) at(i uint32) []byte { return d.texts.get(d.refs[i]) }

// slot is where b is, or would be, in the table.
func (d *dictionary) slot(b []byte) int {
	mask := len(d.table) - 1
	k := int(maphash.Bytes(d.seed, b)) & mask //nolint:gosec // only its lowest bits count
	for d.table[k] != 0 && !bytes.Equal(d.at(d.table[k]-1), b) {
		k = (k + 1) & mask
	}
	return k
}

func (d *dictionary) find(b []byte) (uint32, bool) {
	p := d.table[d.slot(b)]
	return p - 1, p != 0
}

// add puts b in, which find didn't find.
func (d *dictionary) add(b []byte) uint32 {
	if 4*len(d.refs) >= 3*len(d.table) {
		d.table = make([]uint32, 2*len(d.table))
		for i := range d.refs {
			d.table[d.slot(d.at(uint32(i)))] = uint32(i) + 1 //nolint:gosec // far fewer
		}
	}
	d.refs = append(d.refs, d.texts.put(b))
	n := uint32(len(d.refs)) //nolint:gosec // far fewer
	d.table[d.slot(b)] = n
	return n - 1
}

// appendAttr writes the form in which an attribute is kept.
func appendAttr(b []byte, a TraceAttr) []byte {
	b = binary.AppendUvarint(b, uint64(a.Key))
	return binary.AppendUvarint(append(b, a.Type), uint64(a.Value))
}

// kept reads what appendAttr and its like wrote.
type kept []byte

func (k *kept) number() uint64 {
	v, n := binary.Uvarint(*k)
	*k = (*k)[n:]
	return v
}

func (k *kept) attrs(into []TraceAttr) []TraceAttr {
	n := int(k.number()) //nolint:gosec // at most MaxTraceAttrs
	into = slices.Grow(into, n)
	for range n {
		a := TraceAttr{Key: uint32(k.number())} //nolint:gosec // a place
		a.Type, *k = (*k)[0], (*k)[1:]
		a.Value = uint32(k.number()) //nolint:gosec // a place
		into = append(into, a)
	}
	return into
}
