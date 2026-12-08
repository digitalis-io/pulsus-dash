package contacts

import (
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestDeliveryRateLimit (#633 §3.3, T16-015): delivery.rateLimit is {count 1–1000,
// intervalSeconds 1–3600}; a bad object is /delivery/rateLimit, a broken bound the member's
// pointer; absent or null is no limit.
func TestDeliveryRateLimit(t *testing.T) {
	bodyWith := func(rl string) []byte {
		return []byte(`{"name":"n","integrations":[],"delivery":{"rateLimit":` + rl + `}}`)
	}
	cases := []struct{ rl, pointer, key string }{
		{`3`, "/delivery/rateLimit", "contact.delivery.rateLimit.invalid"},
		{`{"count":30}`, "/delivery/rateLimit", "contact.delivery.rateLimit.invalid"},
		{`{"count":30,"intervalSeconds":60,"burst":1}`, "/delivery/rateLimit", "contact.delivery.rateLimit.invalid"},
		{`{"count":0,"intervalSeconds":60}`, "/delivery/rateLimit/count", "contact.delivery.rateLimit.count.invalid"},
		{`{"count":1001,"intervalSeconds":60}`, "/delivery/rateLimit/count", "contact.delivery.rateLimit.count.invalid"},
		{`{"count":30,"intervalSeconds":0}`, "/delivery/rateLimit/intervalSeconds", "contact.delivery.rateLimit.intervalSeconds.invalid"},
		{`{"count":30,"intervalSeconds":3601}`, "/delivery/rateLimit/intervalSeconds", "contact.delivery.rateLimit.intervalSeconds.invalid"},
		{`{"count":"30","intervalSeconds":60}`, "/delivery/rateLimit/count", "contact.delivery.rateLimit.count.invalid"},
	}
	for _, tc := range cases {
		_, err := prepare(bodyWith(tc.rl), "", nil)
		if fs := fieldsOf(t, err); !hasField(fs, tc.pointer, tc.key) || len(fs) != 1 {
			t.Errorf("rateLimit %s: %+v, want only %s %s", tc.rl, fs, tc.pointer, tc.key)
		}
	}
	for rl, want := range map[string]*core.ContactPointRateLimit{
		`{"count":1,"intervalSeconds":1}`:       {Count: 1, IntervalSeconds: 1},
		`{"count":1000,"intervalSeconds":3600}`: {Count: 1000, IntervalSeconds: 3600},
		`null`:                                  nil,
	} {
		p, err := prepare(bodyWith(rl), "", nil)
		if err != nil {
			t.Fatalf("rateLimit %s: %v", rl, err)
		}
		if (want == nil) != (p.Delivery.RateLimit == nil) || (want != nil && *want != *p.Delivery.RateLimit) {
			t.Errorf("rateLimit %s = %+v, want %+v", rl, p.Delivery.RateLimit, want)
		}
	}
	b, err := deliveryJSON(core.ContactPointDelivery{Retries: 5, TimeoutSeconds: 10, SendResolved: true})
	if err != nil || strings.Contains(string(b), "rateLimit") {
		t.Errorf("delivery without a limit stored as %s, %v; want no rateLimit member", b, err)
	}
}
