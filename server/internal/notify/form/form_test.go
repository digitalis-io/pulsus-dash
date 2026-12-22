package form

import (
	"strings"
	"testing"
)

// TestCheckURL (ALR-062, #755 code review r1 #4): a receiver URL is absolute https (http when
// allowed), without user info, at most 2048 bytes and without any whitespace; an escaped space and
// every valid character are accepted.
func TestCheckURL(t *testing.T) {
	for _, u := range []string{"https://hooks.example.test", "https://hooks.example.test:8443/a%20b/c+d?q=a+b&sig=x%2By~-_.!*'();:@,/?$[]#frag",
		"https://[2001:db8::1]/x", "https://hooks.example.test/caf\u00e9", "https://hooks.example.test/?q=%E3%80%80", "HTTPS://Hooks.Example.Test/T000/B000/x"} {
		if !CheckURL(u, false) {
			t.Errorf("%q refused", u)
		}
	}
	const ok = "https://hooks.example.test/x?sig=y"
	for _, ws := range []string{" ", "\t", "\n", "\r", "\u00a0", "\u2028", "\u3000"} {
		for _, u := range []string{ok + ws, ws + ok, strings.Replace(ok, "/x", "/x"+ws+"y", 1), strings.Replace(ok, "sig=", "sig="+ws, 1)} {
			if CheckURL(u, true) {
				t.Errorf("%q accepted", u)
			}
		}
	}
	for _, u := range []string{"http://hooks.example.test/x", "/x", "https:///x", "https://u:p@hooks.example.test/x", "ftp://hooks.example.test/x", ""} {
		if CheckURL(u, false) {
			t.Errorf("%q accepted", u)
		}
	}
	if !CheckURL("http://hooks.example.test/x", true) {
		t.Error("http refused although allowed")
	}
}
