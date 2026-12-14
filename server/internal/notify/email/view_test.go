package email

import (
	"slices"
	"strings"
	"testing"
)

// TestEmailView (#709, ALR-013): a body Render built (a Subject with é) reads back as its
// addresses, its decoded subject and its text and HTML parts.
func TestEmailView(t *testing.T) {
	nt, err := New(Options{})
	if err != nil {
		t.Fatal(err)
	}
	n := firing("")
	n.Title = "Café · checkout 5xx"
	body := renderBody(t, nt, n, deliveryCtx(t, baseSettings(), nflogKey(1), fixedNow))
	v, err := View(body)
	if err != nil {
		t.Fatalf("View: %v", err)
	}
	if v.From != "alerts@example.test" || !slices.Equal(v.To, []string{"ops@example.test"}) || !slices.Equal(v.Cc, []string{"lead@example.test"}) {
		t.Errorf("addresses from %q to %v cc %v", v.From, v.To, v.Cc)
	}
	if v.Subject != n.Title {
		t.Errorf("subject %q, want %q", v.Subject, n.Title)
	}
	if v.Text != n.Body {
		t.Errorf("text %q, want %q", v.Text, n.Body)
	}
	if !strings.Contains(v.HTML, "<body>"+n.HTML+"</body>") {
		t.Errorf("html %q does not hold the fragment", v.HTML)
	}
	if _, err := View([]byte("not a body")); err == nil {
		t.Error("View accepted a body without a frame")
	}
}
