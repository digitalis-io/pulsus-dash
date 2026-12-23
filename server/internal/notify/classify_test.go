package notify

import (
	"context"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// TestRetryAfterParse: seconds, an HTTP-date against the response's Date, negative, unparsable,
// large and overflowing values (T16-014).
func TestRetryAfterParse(t *testing.T) {
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	date := now.Add(-time.Hour) // the receiver's clock is an hour behind ours
	cases := []struct {
		name, value, date string
		want              time.Duration
		ok                bool
	}{
		{"seconds", "7", "", 7 * time.Second, true},
		{"http-date", date.Add(10 * time.Second).Format(http.TimeFormat), date.Format(http.TimeFormat), 10 * time.Second, true},
		{"http-date without Date", now.Add(20 * time.Second).Format(http.TimeFormat), "", 20 * time.Second, true},
		{"negative", "-3", "", 0, true},
		{"http-date, fractional clock", now.Add(10 * time.Second).Format(http.TimeFormat), "", 10 * time.Second, true},
		{"unparsable", "x", "", 0, false},
		{"large", "99999", "", 99999 * time.Second, true},
		{"overflow", "10000000000000", "", RetryAfterBeyond, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			at := now
			if tc.name == "http-date, fractional clock" {
				at = now.Add(300 * time.Millisecond) // 9.7 s before the asked time: rounded up, never earlier
			}
			got, ok := ParseRetryAfter(tc.value, tc.date, at)
			if got != tc.want || ok != tc.ok {
				t.Errorf("ParseRetryAfter(%q, %q) = %v, %v; want %v, %v", tc.value, tc.date, got, ok, tc.want, tc.ok)
			}
		})
	}
	if RetryAfterBeyond <= 168*time.Hour {
		t.Errorf("RetryAfterBeyond %v is not beyond the longest lifetime", RetryAfterBeyond)
	}
}

func httpErr(code int, ra time.Duration) error {
	return &secrets.SendError{Class: secrets.ClassHTTPStatus, Status: code, RetryAfter: ra, Detail: "receiver answered HTTP " + http.StatusText(code)}
}

func classErr(c secrets.SendClass) error {
	return &secrets.SendError{Class: c, Detail: string(c)}
}

// TestClassify: every HTTP row of §3.5 and each of the secret store's classes map to their kind;
// a send the drain cancelled retries at once; an exhausted retryable outcome is failed.
func TestClassify(t *testing.T) {
	cases := []struct {
		name    string
		err     error
		drained bool
		kind    Kind
		class   secrets.SendClass
		now     bool
	}{
		{"2xx", nil, false, KindOK, "", false},
		{"429", httpErr(429, 7*time.Second), false, KindRateLimited, secrets.ClassHTTPStatus, false},
		{"408", httpErr(408, 0), false, KindRetryable, secrets.ClassHTTPStatus, false},
		{"425", httpErr(425, 0), false, KindRetryable, secrets.ClassHTTPStatus, false},
		{"500", httpErr(500, 0), false, KindRetryable, secrets.ClassHTTPStatus, false},
		{"503", httpErr(503, 2*time.Second), false, KindRetryable, secrets.ClassHTTPStatus, false},
		{"302", httpErr(302, 0), false, KindPermanent, secrets.ClassHTTPStatus, false},
		{"307", httpErr(307, 0), false, KindPermanent, secrets.ClassHTTPStatus, false},
		{"101", httpErr(101, 0), false, KindPermanent, secrets.ClassHTTPStatus, false},
		{"400", httpErr(400, 0), false, KindPermanent, secrets.ClassHTTPStatus, false},
		{"404", httpErr(404, 0), false, KindPermanent, secrets.ClassHTTPStatus, false},
		{"402", httpErr(402, 0), false, KindPermanent, secrets.ClassHTTPStatus, false},
		{"409", httpErr(409, 0), false, KindPermanent, secrets.ClassHTTPStatus, false},
		{"409 conflict", &secrets.SendError{Class: secrets.ClassHTTPStatus, Status: 409, Reason: "conflict"}, false, KindRetryable, secrets.ClassHTTPStatus, false},
		{"422", httpErr(422, 0), false, KindPermanent, secrets.ClassHTTPStatus, false},
		{"body_too_large", classErr(secrets.ClassBodyTooLarge), false, KindPermanent, secrets.ClassBodyTooLarge, false},
		{"canceled", classErr(secrets.ClassCanceled), false, KindRetryable, secrets.ClassCanceled, false},
		{"canceled by the drain", classErr(secrets.ClassCanceled), true, KindRetryable, secrets.ClassCanceled, true},
		{"timeout", classErr(secrets.ClassTimeout), false, KindRetryable, secrets.ClassTimeout, false},
		{"dns", classErr(secrets.ClassDNS), false, KindRetryable, secrets.ClassDNS, false},
		{"connect_refused", classErr(secrets.ClassConnectRefused), false, KindRetryable, secrets.ClassConnectRefused, false},
		{"connection_reset", classErr(secrets.ClassConnectionReset), false, KindRetryable, secrets.ClassConnectionReset, false},
		{"tls", classErr(secrets.ClassTLS), false, KindPermanent, secrets.ClassTLS, false},
		{"internal", classErr(secrets.ClassInternal), false, KindPermanent, secrets.ClassInternal, false},
		{"not a SendError", errors.New("boom"), false, KindPermanent, secrets.ClassInternal, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			o := Classify(tc.err, tc.drained)
			if o.Kind != tc.kind || o.Class != tc.class || o.RetryNow != tc.now {
				t.Errorf("Classify = %+v, want kind %d class %q now %v", o, tc.kind, tc.class, tc.now)
			}
			var se *secrets.SendError
			if errors.As(tc.err, &se) {
				if o.Error != se.Error() || o.Status != se.Status || o.RetryAfter != se.RetryAfter {
					t.Errorf("Classify kept %q %d %v, want the SendError's %q %d %v", o.Error, o.Status, o.RetryAfter, se.Error(), se.Status, se.RetryAfter)
				}
			}
			if tc.err == nil && o.Error != "" {
				t.Errorf("2xx error %q, want none", o.Error)
			}
		})
	}
	if o := Classify(errors.New("x: https://h/secret?token=t"), false); o.Error != "send failed: internal error during send" {
		t.Errorf("a raw error kept %q, want the fixed internal text", o.Error)
	}
	rows := []struct {
		o               Outcome
		exhausted, test bool
		want            string
	}{
		{Outcome{Kind: KindOK}, false, false, "delivered"},
		{Outcome{Kind: KindRateLimited}, false, false, "rate_limited"},
		{Outcome{Kind: KindRateLimited}, true, false, "failed"},
		{Outcome{Kind: KindRetryable}, false, false, "retrying"},
		{Outcome{Kind: KindRetryable}, true, false, "failed"},
		{Outcome{Kind: KindPermanent}, false, false, "failed"},
		{Outcome{Kind: KindOK}, false, true, "test"},
		{Outcome{Kind: KindPermanent}, true, true, "test"},
	}
	for _, r := range rows {
		if got := RowStatus(r.o, r.exhausted, r.test); got != r.want {
			t.Errorf("RowStatus(%+v, %v, %v) = %q, want %q", r.o, r.exhausted, r.test, got, r.want)
		}
	}
}

// TestClassifyRefusal (#615): an egress refusal keeps its reason and is permanent; a 3xx answer
// is refused as a redirect (never followed); every other outcome has no refusal.
func TestClassifyRefusal(t *testing.T) {
	o := Classify(&secrets.SendError{Class: secrets.ClassInternal, Refusal: "cluster_cidr", Detail: "egress policy refused the receiver"}, false)
	if o.Kind != KindPermanent || o.Refusal != "cluster_cidr" || o.Class != secrets.ClassInternal {
		t.Errorf("refusal: %+v, want permanent internal cluster_cidr", o)
	}
	for _, code := range []int{301, 302, 307, 308} {
		if o := Classify(httpErr(code, 0), false); o.Kind != KindPermanent || o.Refusal != "redirect" {
			t.Errorf("%d: %+v, want permanent redirect", code, o)
		}
	}
	for _, err := range []error{nil, httpErr(400, 0), httpErr(503, 0), classErr(secrets.ClassInternal), classErr(secrets.ClassDNS), errors.New("x")} {
		if o := Classify(err, false); o.Refusal != "" {
			t.Errorf("%v: refusal %q, want none", err, o.Refusal)
		}
	}
}

// TestClassifySMTP (#574 §4.4): an SMTP 4xx reply is retryable without a Retry-After, a 5xx
// reply and a local stop (code 0) are permanent; each keeps its fixed text.
func TestClassifySMTP(t *testing.T) {
	smtp := func(code int, reason secrets.ReceiverReason) error {
		return secrets.UseAll(nil, func([][]byte) error { return &secrets.SMTPReply{Code: code, Reason: reason} })
	}
	cases := []struct {
		err    error
		kind   Kind
		status int
		text   string
	}{
		{smtp(421, ""), KindRetryable, 421, "send failed: receiver answered SMTP 421"},
		{smtp(451, ""), KindRetryable, 451, "send failed: receiver answered SMTP 451"},
		{smtp(550, ""), KindPermanent, 550, "send failed: receiver answered SMTP 550"},
		{smtp(554, ""), KindPermanent, 554, "send failed: receiver answered SMTP 554"},
		{smtp(0, "starttls_unavailable"), KindPermanent, 0, "send failed: SMTP send stopped (starttls_unavailable)"},
	}
	for _, tc := range cases {
		o := Classify(tc.err, false)
		if o.Kind != tc.kind || o.Class != secrets.ClassSMTPReply || o.Status != tc.status || o.Error != tc.text || o.RetryAfter != 0 || o.Refusal != "" {
			t.Errorf("%v: %+v, want kind %d smtp_reply %d %q", tc.err, o, tc.kind, tc.status, tc.text)
		}
	}
}

// TestClassifyOAuth2 (#602, T16-014): a failed token request is rate limited on 429 (the token
// endpoint's Retry-After), retryable on 408, 425, 5xx, token_expired and every unreachable reason
// but token_tls, and permanent otherwise; a cached token the receiver rejected is retryable.
func TestClassifyOAuth2(t *testing.T) {
	cases := []struct {
		name string
		err  error
		kind Kind
		ra   time.Duration
	}{
		{"429", &secrets.TokenEndpoint{Code: 429, RetryAfter: 2 * time.Second, Reason: "other"}, KindRateLimited, 2 * time.Second},
		{"408", &secrets.TokenEndpoint{Code: 408, Reason: "other"}, KindRetryable, 0},
		{"425", &secrets.TokenEndpoint{Code: 425, Reason: "other"}, KindRetryable, 0},
		{"503", &secrets.TokenEndpoint{Code: 503, Reason: "other"}, KindRetryable, 0},
		{"token_expired", &secrets.TokenEndpoint{Code: 200, Reason: "token_expired"}, KindRetryable, 0},
		{"timeout", &secrets.TokenEndpoint{Cause: context.DeadlineExceeded}, KindRetryable, 0},
		{"dns", &secrets.TokenEndpoint{Cause: &net.DNSError{Err: "no such host", IsNotFound: true}}, KindRetryable, 0},
		{"refused", &secrets.TokenEndpoint{Cause: syscall.ECONNREFUSED}, KindRetryable, 0},
		{"reset", &secrets.TokenEndpoint{Cause: syscall.ECONNRESET}, KindRetryable, 0},
		{"unreachable", &secrets.TokenEndpoint{Cause: errors.New("x")}, KindRetryable, 0},
		{"token_tls", &secrets.TokenEndpoint{Cause: x509.UnknownAuthorityError{}}, KindPermanent, 0},
		{"invalid 2xx", &secrets.TokenEndpoint{Code: 200, Reason: "token_response_invalid"}, KindPermanent, 0},
		{"3xx", &secrets.TokenEndpoint{Code: 302, Reason: "other"}, KindPermanent, 0},
		{"401", &secrets.TokenEndpoint{Code: 401, Reason: "invalid_client"}, KindPermanent, 0},
		{"400", &secrets.TokenEndpoint{Code: 400, Reason: "invalid_scope"}, KindPermanent, 0},
		{"token_rejected", &secrets.HTTPStatus{Code: 401, Reason: "token_rejected"}, KindRetryable, 0},
		{"plain 401", &secrets.HTTPStatus{Code: 401}, KindPermanent, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			o := Classify(secrets.UseAll(nil, func([][]byte) error { return tc.err }), false)
			if o.Kind != tc.kind || o.RetryAfter != tc.ra {
				t.Errorf("kind %v retry-after %v (class %q), want %v %v", o.Kind, o.RetryAfter, o.Class, tc.kind, tc.ra)
			}
			var te *secrets.TokenEndpoint
			if errors.As(tc.err, &te) && o.Class != secrets.ClassOAuth2Token {
				t.Errorf("class %q, want oauth2_token", o.Class)
			}
		})
	}
}

// TestBodyRefused (#790): only an answer about the message's content or size is a reason to send it again
// without what it took over. The same status from a token endpoint is not about the message.
func TestBodyRefused(t *testing.T) {
	smtp := func(code int, reason secrets.ReceiverReason) error {
		return &secrets.SendError{Class: secrets.ClassSMTPReply, Status: code, Reason: reason}
	}
	for _, tc := range []struct {
		name string
		err  error
		want bool
	}{
		{"400", httpErr(400, 0), true}, {"413", httpErr(413, 0), true}, {"422", httpErr(422, 0), true},
		{"smtp 552", smtp(552, ""), true}, {"smtp 554", smtp(554, ""), true}, {"smtp size_exceeded", smtp(0, "size_exceeded"), true},
		{"delivered", nil, false}, {"302", httpErr(302, 0), false}, {"401", httpErr(401, 0), false}, {"403", httpErr(403, 0), false},
		{"404", httpErr(404, 0), false}, {"410", httpErr(410, 0), false}, {"429", httpErr(429, 0), false}, {"503", httpErr(503, 0), false},
		{"smtp 550", smtp(550, ""), false}, {"smtp 452", smtp(452, ""), false}, {"smtp other stop", smtp(0, "starttls_unavailable"), false},
		{"token endpoint 400", &secrets.SendError{Class: secrets.ClassOAuth2Token, Status: 400}, false},
		{"tls", classErr(secrets.ClassTLS), false}, {"timeout", classErr(secrets.ClassTimeout), false},
	} {
		if got := bodyRefused(Classify(tc.err, false)); got != tc.want {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}

// TestHasNews (#757 §3.2, code review r1 #2, #3): where the history marks the alerts, only its marks count,
// so a change of state is no news whatever the reason. The reason counts for a message that is never marked,
// and when the history could not be read any firing message is news.
func TestHasNews(t *testing.T) {
	key := strings.Repeat("ab", alertKeyLen)
	for _, c := range []struct {
		name, reason, group, key string
		isNew, failed, ended     bool
		want                     bool
	}{
		{"new", "first", "g", key, true, false, false, true}, {"new in a repeat", "repeat", "g", key, true, false, false, true},
		{"a change of state", "new_alerts", "g", key, false, false, false, false}, {"known", "repeat", "g", key, false, false, false, false},
		{"not read", "some_resolved", "g", key, false, true, false, true}, {"not read, ended", "all_resolved", "g", key, false, true, true, false},
		{"watchdog, joins", "new_alerts", MetaGroupKey, "", false, false, false, true}, {"watchdog, repeat", "repeat", MetaGroupKey, "", false, false, false, false},
		{"without keys, first", "first", "g", "", false, false, false, true}, {"without keys, repeat", "repeat", "g", "", false, false, false, false},
	} {
		n := Notification{Reason: c.reason, GroupKey: c.group, Status: "firing", MarksFailed: c.failed, Alerts: []Alert{{Status: "firing", Key: c.key}, {Status: "firing", Key: c.key, New: c.isNew}}}
		if c.ended {
			n.Status, n.Alerts = "resolved", []Alert{{Status: "resolved", Key: c.key}}
		}
		if got := HasNews(&n); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}
