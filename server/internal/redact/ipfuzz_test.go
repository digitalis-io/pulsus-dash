package redact

import (
	"net/netip"
	"strconv"
	"strings"
	"testing"
)

// FuzzIPAfterFieldName (review r4 New 1, r5): with the ip detector on, a field name, a colon, a
// valid IPv4 or IPv6 address and a port or punctuation suffix never leave the address's text in
// the output.
func FuzzIPAfterFieldName(f *testing.F) {
	for _, s := range []struct {
		name string
		addr []byte
	}{
		{"host", []byte{10, 0, 0, 1}}, {"node", []byte{0x20, 0x01, 0x0d, 0xb8, 15: 1}}, {"cafe", []byte{15: 1}},
		{"a", []byte{10: 0xff, 11: 0xff, 12: 10, 15: 1}}, {"", []byte{15: 1}}, {"bad-beef_1", []byte{0xfe, 0x80, 15: 2}},
	} {
		f.Add(s.name, s.addr, uint16(443), uint8(0))
		f.Add(s.name, s.addr, uint16(8080), uint8(1))
	}
	d := DefaultDoc()
	d.Detectors.IP = true
	p, err := Compile(d)
	if err != nil {
		f.Fatal(err)
	}
	f.Fuzz(func(t *testing.T, name string, raw []byte, suffix uint16, kind uint8) {
		name = strings.Map(func(r rune) rune {
			if r < 128 && (r == '_' || r == '-' || r >= '0' && r <= '9' || r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z') {
				return r
			}
			return -1
		}, name)
		var a netip.Addr
		switch {
		case len(raw) >= 16:
			a = netip.AddrFrom16([16]byte(raw[:16]))
		case len(raw) >= 4:
			a = netip.AddrFrom4([4]byte(raw[:4]))
		default:
			return
		}
		text := a.String()
		// A suffix after the address: a dotted or colon port, or prose punctuation.
		tail := ""
		switch kind % 6 {
		case 0:
			tail = "." + strconv.Itoa(int(suffix))
		case 1:
			tail = ":" + strconv.Itoa(int(suffix))
		case 2:
			tail = "."
		case 3:
			tail = ","
		case 4:
			tail = ":"
		}
		out, err := p.Apply("", name+":"+text+tail)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(out, text) {
			t.Fatalf("%q → %q keeps the address %s", name+":"+text+tail, out, text)
		}
	})
}
