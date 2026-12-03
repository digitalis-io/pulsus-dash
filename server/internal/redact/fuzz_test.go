package redact

import "testing"

// FuzzApplyNoEmail (T18-024): Apply never panics, and no e-mail address survives it.
func FuzzApplyNoEmail(f *testing.F) {
	for _, s := range []string{"ops@example.test", "card 4111 1111 1111 1111", "GB82WEST12345698765432", "id AKIAZZZZZZZZZZZZZZZZ",
		s36, "password=Zq8vT2mL9xR4kP7w", "call +44 20 7946 0958", "host 10.0.0.1", "ts=1733212345678123", "4111111111111112",
		"token=aaaaaaaaaaaaaaaa", "id CUST-123456 x", "a@b.ioCUST-000001", "a@b.io a@b.io", "x@y.zz@w.io", ""} {
		f.Add("", s)
		f.Add("note", s)
	}
	p, err := Compile(rulesDoc(Rule{Name: "customer-ref", Match: "value", Pattern: "CUST-[0-9]{6}"}))
	if err != nil {
		f.Fatal(err)
	}
	f.Fuzz(func(t *testing.T, key, value string) {
		for _, pol := range []Policy{Default(), p} {
			out, err := pol.Apply(key, value)
			if err != nil {
				t.Fatalf("Apply: %v", err)
			}
			if loc := emailPattern.FindStringIndex(out); loc != nil {
				t.Fatalf("output %q of %q keeps an e-mail address %q", out, value, out[loc[0]:loc[1]])
			}
		}
	})
}
