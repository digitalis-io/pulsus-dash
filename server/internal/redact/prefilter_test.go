package redact

import (
	"errors"
	"testing"
)

// The detector prefilter (#670 §3.1) skips a detector only when a value lacks a necessary
// condition of its pattern, so Apply's output and error are those of running every detector.

// prefilterValues are the differential test's values: the fuzz seeds, hosts, cards, IBANs, phones,
// secrets (also with the Unicode folds of k and s), HTML and non-ASCII text.
var prefilterValues = []string{
	"", "ops@example.test", "card 4111 1111 1111 1111", "GB82WEST12345698765432", "GB82 WEST 1234 5698 7654 32 REF",
	"id AKIAZZZZZZZZZZZZZZZZ", s36, "password=Zq8vT2mL9xR4kP7w", "Key=Zq8vT2mL9xR4kP7w", "KEY: 'Zq8vT2mL9xR4kP7w'",
	"paſsword=Zq8vT2mL9xR4kP7w", "Key=Zq8vT2mL9xR4kP7w", "toKen=Zq8vT2mL9xR4kP7w", "bearer Zq8vT2mL9xR4kP7wQ",
	"authorization: Bearer abcdefghijklmnop", "pwd=Zq8vT2mL9xR4kP7w", "secret=aaaaaaaaaaaaaaaa", "call +44 20 7946 0958",
	"+1 555 0100", "+12345678", "+1234567", "host 10.0.0.1", "10.0.0.1:8080", "2001:db8::1", "host:::1", "a:::ffff:10.0.0.1",
	"ts=1733212345678123", "4111111111111112", "4111111111111111", "5500 0000 0000 0004", "378282246310005", "6011111111111117",
	"4 4111111111111111", "4111 1111 1111 1111 22", "token=aaaaaaaaaaaaaaaa", "id CUST-123456 x", "a@b.ioCUST-000001",
	"a@b.io a@b.io", "x@y.zz@w.io", "host-1.example.net:9100", "j99999", "job-12345", "<b>alert</b> & \"quoted\"",
	"<script>a@b.io</script>", "DE89370400440532013000", "DE89 3704 0044 0532 0130 00", "FR1420041010050500013M02606",
	"AB12CDEFGHIJKLMNOP", "ABCDEFGHIJKLMNOP12", "ÄÖÜ äöü 東京 4111111111111111", "Ꮮ@example.test", "ü@b.io", "\xff\xfe",
	"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "xoxb-1234567890-abcdef",
	"-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----", "ref TCK-1234 for a@b.io", "TCK-9999",
	"0000000000000", "1234567890123", "AAAAAAAAAAAAA12", "12 34 56 78 90 12 34", "@+", "+0 1234 5678",
}

// prefilterPolicies are the default floor, the floor with ip on, and three value rules.
func prefilterPolicies(t testing.TB) []Policy {
	t.Helper()
	ip := DefaultDoc()
	ip.Detectors.IP = true
	rules := DefaultDoc()
	rules.Detectors.IP = true
	rules.Rules = []Rule{{Name: "customer-ref", Match: "value", Pattern: "CUST-[0-9]{6}"},
		{Name: "ticket", Match: "value", Pattern: "TCK-[0-9]{4}"}, {Name: "html", Match: "value", Pattern: "<[a-z]+>"}}
	out := []Policy{Default()}
	for _, d := range []Doc{ip, rules} {
		p, err := Compile(d)
		if err != nil {
			t.Fatalf("Compile: %v", err)
		}
		out = append(out, p)
	}
	return out
}

// applyBoth is Apply with the prefilter and with every detector run (the reference).
func applyBoth(p Policy, key, value string) (got, want string, gotErr, wantErr error) {
	got, gotErr = p.Apply(key, value)
	noPrefilter = true
	defer func() { noPrefilter = false }()
	want, wantErr = p.Apply(key, value)
	return got, want, gotErr, wantErr
}

// naiveFacts counts a value's byte classes one byte at a time.
func naiveFacts(v string) facts {
	f := facts{ascii: true}
	for i := 0; i < len(v); i++ {
		switch c := v[i]; {
		case c >= '0' && c <= '9':
			f.digits++
		case c >= 'A' && c <= 'Z':
			f.upper++
		case c == '@':
			f.at = true
		case c == '+':
			f.plus = true
		case c >= 0x80:
			f.ascii = false
		}
	}
	return f
}

// TestPrefilterSame (T16-019): with the prefilter, Apply's output and error equal those of every
// detector run, for every value, policy and key; scan counts the byte classes.
func TestPrefilterSame(t *testing.T) {
	if got, want := scan("Ab1@+é 22 ZZ"), (facts{digits: 3, upper: 3, at: true, plus: true}); got != want {
		t.Errorf("scan = %+v, want %+v", got, want)
	}
	if got := scan("plain"); !got.ascii || got.digits != 0 {
		t.Errorf("scan(plain) = %+v, want ascii and no digits", got)
	}
	for _, p := range prefilterPolicies(t) {
		for _, key := range []string{"", "note"} {
			for _, v := range prefilterValues {
				got, want, gotErr, wantErr := applyBoth(p, key, v)
				if got != want || !errors.Is(gotErr, wantErr) {
					t.Errorf("Apply(%q, %q) = %q, %v; every detector gives %q, %v", key, v, got, gotErr, want, wantErr)
				}
			}
		}
	}
}

// FuzzPrefilterSame (T16-019): the same equality for any key and value; scan agrees with a
// byte-by-byte count.
func FuzzPrefilterSame(f *testing.F) {
	for _, v := range prefilterValues {
		f.Add("", v)
		f.Add("note", v)
	}
	pols := prefilterPolicies(f)
	f.Fuzz(func(t *testing.T, key, value string) {
		if got, want := scan(value), naiveFacts(value); got != want {
			t.Fatalf("scan(%q) = %+v, want %+v", value, got, want)
		}
		for _, p := range pols {
			got, want, gotErr, wantErr := applyBoth(p, key, value)
			if got != want || (gotErr == nil) != (wantErr == nil) {
				t.Fatalf("Apply(%q, %q) = %q, %v; every detector gives %q, %v", key, value, got, gotErr, want, wantErr)
			}
		}
	})
}
