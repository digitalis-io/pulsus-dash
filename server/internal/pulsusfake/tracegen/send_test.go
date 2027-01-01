package tracegen

import (
	"bytes"
	"strings"
	"testing"
	"time"
)

// What may be sent to a real source: it is of now, has an id of its own, and each place in it bears the mark.
func TestToSend(t *testing.T) {
	end := time.Date(2026, 12, 31, 8, 0, 0, 0, time.UTC).UnixNano()
	ids := map[string]string{}
	check := func(name string, tr Trace, from int64) {
		t.Helper()
		if old, ok := ids[tr.ID]; ok || len(tr.ID) != 32 {
			t.Errorf("%s: id %q is that of %q, or no id", name, tr.ID, old)
		}
		ids[tr.ID] = name
		var last int64
		for sp := range tr.Spans {
			last = max(last, sp.End)
			if sp.Start < from || sp.Start > end || sp.End > end {
				t.Fatalf("%s: %q isn't between %d and %d", name, sp.Name, from, end)
			}
			marked := false
			for _, a := range sp.Res.Attrs {
				v, _ := a.Value.(string)
				if a.Key == "service.name" || a.Key == "k8s.pod.name" || a.Key == "hall" {
					if !strings.HasPrefix(v, "made-up-") {
						t.Fatalf("%s: %s is called %q", name, a.Key, v)
					}
					marked = true
				}
			}
			if !marked {
				t.Fatalf("%s: %q has no place with a mark", name, sp.Name)
			}
		}
		if last <= from {
			t.Errorf("%s has no steps", name)
		}
	}
	for _, n := range Names {
		tr, ok := EndingAt(n, end)
		if ok == (n == "plain" || n == "over") {
			t.Errorf("%s: to be sent: %v", n, ok)
		}
		if !ok {
			continue
		}
		check(n, tr, end-int64(3*time.Minute))
		if old := ID(n); old == tr.ID {
			t.Errorf("%s has the id of the one in the fixtures", n)
		}
		again, _ := EndingAt(n, end-1e9)
		check(n+" a second before", again, end-int64(3*time.Minute))
	}
	for i := range int64(400) {
		sec := end/1e9 - (i+1)*Every
		check("world", World(sec), sec*1e9)
	}
	if _, ok := EndingAt("nobody", end); ok {
		t.Error("a trace that isn't there")
	}
}

// The traces of the fixtures don't change by it.
func TestNamedStay(t *testing.T) {
	var a, b bytes.Buffer
	one, _ := Named("typical")
	two, _ := tell("typical", ID("typical"), namedAt)
	if WriteOTLP(&a, one) != nil || WriteOTLP(&b, two) != nil || !bytes.Equal(a.Bytes(), b.Bytes()) {
		t.Error("typical isn't the same")
	}
}
