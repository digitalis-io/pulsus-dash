package auth

import (
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The tag of a known browser's cookie holds for its value, the person, the organisation and the server's keys only.
func TestDeviceTags(t *testing.T) {
	org := core.OrgID(uuid.New())
	now, before := []byte("key of today"), []byte("key of yesterday")
	keys := [][]byte{now, before}
	value, _, err := newToken()
	if err != nil {
		t.Fatal(err)
	}
	ada := Device{}.tagged(value, keys, org, "ada@example.org")
	d := ParseDevice(ada)
	if !d.ok || d.Token != ParseToken(value) || !d.vouched(keys, org, "ada@example.org") {
		t.Fatalf("the cookie just made: %+v", d)
	}
	other, _, _ := newToken()
	for what, no := range map[string]bool{
		"another person":       d.vouched(keys, org, "ben@example.org"),
		"another organisation": d.vouched(keys, core.OrgID(uuid.New()), "ada@example.org"),
		"another key":          d.vouched([][]byte{before}, org, "ada@example.org"),
		"no key":               d.vouched(nil, org, "ada@example.org"),
		"no tag":               ParseDevice(value).vouched(keys, org, "ada@example.org"),
		"the tag moved":        ParseDevice(other+ada[len(value):]).vouched(keys, org, "ada@example.org"),
		"no cookie":            Device{}.vouched(keys, org, "ada@example.org"),
	} {
		if no {
			t.Errorf("%s: vouched for", what)
		}
	}
	if s := d.tagged(value, keys, org, "ada@example.org"); s != ada {
		t.Errorf("signed in again: %q, want the same cookie again", s)
	}
	// A rotation of the KEK: yesterday's tag still holds, and is replaced.
	old := ParseDevice(Device{}.tagged(value, [][]byte{before}, org, "ada@example.org"))
	if x := ParseDevice(old.tagged(value, keys, org, "ada@example.org")); len(x.tags) != 1 {
		t.Errorf("her old tag stays beside the new one: %v", x.tags)
	}
	if !old.vouched(keys, org, "ada@example.org") || !ParseDevice(old.tagged(value, keys, org, "ada@example.org")).vouched([][]byte{now}, org, "ada@example.org") {
		t.Error("after a rotation")
	}
	// People who share a browser keep theirs, the last four of them.
	shared := d
	people := []string{"ada@example.org", "b@example.org", "c@example.org", "d@example.org", "e@example.org"}
	for _, p := range people[1:] {
		shared = ParseDevice(shared.tagged(value, keys, org, p))
	}
	for i, p := range people {
		if got := shared.vouched(keys, org, p); got != (i > 0) {
			t.Errorf("person %d of a shared browser: %v", i, got)
		}
	}
	for _, bad := range []string{"", ".", "x", value + ".", value + ".short", ada + strings.Repeat(ada[len(value):], 4), value + "." + value} {
		if x := ParseDevice(bad); x.ok || len(x.tags) != 0 {
			t.Errorf("%q is read as %+v", bad, x)
		}
	}
	// Who has signed in last stands first, so the one who uses the browser most keeps theirs.
	often := d
	for _, p := range []string{"b@example.org", "c@example.org", "d@example.org", people[0], "e@example.org"} {
		often = ParseDevice(often.tagged(value, keys, org, p))
	}
	if !often.vouched(keys, org, people[0]) || often.vouched(keys, org, "b@example.org") {
		t.Error("the order isn't that of the last sign-in")
	}
	// A server without a KEK makes none.
	if s := (Device{}).tagged(value, nil, org, "ada@example.org"); s != value {
		t.Errorf("without a key: %q", s)
	}
}
