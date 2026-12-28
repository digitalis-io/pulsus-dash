package auth

import (
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"hash/crc32"
	"log/slog"
	"math/big"
	"regexp"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// unit:token-format. The vector is worked out here a second way, digit by digit; no token stands in the repository.
func TestTokenFormat(t *testing.T) {
	var b [32]byte
	for i := range b {
		b[i] = byte(i*7 + 1)
	}
	const alphabet = "0123456789" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ" + "abcdefghijklmnopqrstuvwxyz"
	digits := func(n *big.Int, chars int) string {
		s := ""
		for range chars {
			var d big.Int
			n, _ = new(big.Int).QuoRem(n, big.NewInt(62), &d)
			i := d.Int64()
			s = alphabet[i:i+1] + s
		}
		return s
	}
	published := regexp.MustCompile(`pulsus_(sa|pat)_[0-9A-Za-z]{49}`)
	for kind, prefix := range map[core.ActorKind]string{core.ActorServiceAccount: "pulsus_sa_", core.ActorUser: "pulsus_pat_"} {
		want := prefix + digits(new(big.Int).SetBytes(b[:]), 43)
		want += digits(big.NewInt(int64(crc32.ChecksumIEEE([]byte(want)))), 6)
		got := tokenText(kind, b)
		if got != want {
			t.Fatalf("%s: the token of the vector differs", kind)
		}
		if !published.MatchString("x "+got+" y") || len(got) != len(prefix)+49 {
			t.Error("the published pattern doesn't match")
		}
		if !parseSecret(got).ok {
			t.Error("a good token is refused")
		}
		for i := range got {
			for _, c := range "0aZ_-" {
				if x := got[:i] + string(c) + got[i+1:]; x != got && parseSecret(x).ok {
					t.Errorf("character %d changed to %c passes", i, c)
				}
			}
		}
		for _, x := range []string{"", got[1:], got[:len(got)-1], got + "0", " " + got, got + "\n", strings.ToUpper(got), strings.ToLower(got)} {
			if parseSecret(x).ok {
				t.Error("a token cut, longer or in another case passes")
			}
		}
	}
	// All bytes set still fit.
	for i := range b {
		b[i] = 0xff
	}
	if !parseSecret(tokenText(core.ActorUser, b)).ok {
		t.Error("the largest number doesn't fit")
	}
	one, s1, err := newSecret(core.ActorServiceAccount)
	two, s2, err2 := newSecret(core.ActorServiceAccount)
	if err != nil || err2 != nil || one == two || s1 == s2 || !s1.ok {
		t.Error("two tokens are the same")
	}
	var log strings.Builder
	slog.New(slog.NewTextHandler(&log, nil)).Info("x", "secret", s1)
	for _, s := range []string{fmt.Sprintf("%v %+v %#v %s", s1, s1, s1, s1), log.String()} {
		if strings.Contains(s, "{") || strings.Contains(s, hex.EncodeToString(s1.hash[:4])) || !strings.Contains(s, "[token]") {
			t.Errorf("the secret prints as %s", s)
		}
	}
}

// unit:bearer: what Authorization may hold (#60 §4), and what of it is a way in: one form.
func TestParseBearer(t *testing.T) {
	good, _, _ := newSecret(core.ActorServiceAccount)
	person, _, _ := newSecret(core.ActorUser)
	bad := good[:len(good)-1] + map[bool]string{true: "1", false: "0"}[strings.HasSuffix(good, "0")]
	std := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	const jwt = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.c2ln"
	for _, x := range []struct {
		name string
		want BearerKind
		h    []string
	}{
		{"nothing", BearerNone, nil},
		{"an empty header", BearerNone, []string{""}},
		{"a token", BearerOurs, []string{"Bearer " + good}},
		{"a person's", BearerOurs, []string{"Bearer " + person}},
		{"lower case", BearerOurs, []string{"bearer " + good}},
		{"more blanks", BearerOurs, []string{"Bearer   " + good + " "}},
		{"no scheme", BearerMalformed, []string{good}},
		{"Token", BearerMalformed, []string{"Token " + good}},
		{"a colon", BearerMalformed, []string{"Bearer: " + good}},
		{"quotes", BearerMalformed, []string{`Bearer "` + good + `"`}},
		{"Basic, as user", BearerMalformed, []string{"Basic " + std(good+":")}},
		{"Basic, as password", BearerMalformed, []string{"Basic " + std("x:"+good)}},
		{"Basic, for URLs, without padding", BearerMalformed, []string{"Basic " + base64.RawURLEncoding.EncodeToString([]byte("ü?:"+good))}},
		{"Basic, not encoded", BearerMalformed, []string{"Basic " + good + ":"}},
		{"encoded behind Bearer", BearerMalformed, []string{"Bearer " + std(good)}},
		{"a parameter", BearerMalformed, []string{`Digest token="` + good + `"`}},
		{"two headers", BearerMalformed, []string{"Bearer " + good, "Bearer " + good}},
		{"beside another", BearerMalformed, []string{"Basic eDp5", "Bearer " + good}},
		{"in one line", BearerMalformed, []string{"Basic eDp5, Bearer " + good}},
		{"a wrong checksum", BearerMalformed, []string{"Bearer " + bad}},
		{"cut off", BearerMalformed, []string{"Bearer " + good[:30]}},
		{"the prefix alone", BearerMalformed, []string{"Bearer pulsus_sa_"}},
		{"upper case", BearerMalformed, []string{"Bearer " + strings.ToUpper(good)}},
		{"hyphens", BearerMalformed, []string{"Token " + strings.ReplaceAll(good, "_", "-")}},
		{"encoded for a URL", BearerMalformed, []string{"Token pulsus%5Fsa%5F" + good[10:]}},
		{"the first letter missing", BearerMalformed, []string{good[1:]}},
		{"a mistyped prefix", BearerMalformed, []string{"Token pulus_pat_" + good[10:]}},
		{"a mistyped prefix in Basic", BearerMalformed, []string{"Basic " + std("x:pulus_sa_"+good[10:])}},
		{"too long, with a token", BearerTooLong, []string{"Basic " + strings.Repeat("a", 66_000), "Bearer " + good}},
		{"long", BearerForeign, []string{"Negotiate " + strings.Repeat("YIIB", 16_000)}},
		{"Basic", BearerForeign, []string{"Basic " + std("someone:a password")}},
		{"a JWT", BearerForeign, []string{"Bearer " + jwt}},
		{"a JWT without a scheme", BearerForeign, []string{jwt}},
		{"Negotiate", BearerForeign, []string{"Negotiate YIIB"}},
		{"opaque", BearerOpaque, []string{"Bearer opaque.of-a-proxy"}},
		{"five parts", BearerOpaque, []string{"Bearer eyJhbGciOiJSU0EifQ.a.b.c.d"}},
		{"empty", BearerOpaque, []string{"Bearer"}},
		{"empty, with a blank", BearerOpaque, []string{"bearer "}},
		{"empty, with a colon", BearerOpaque, []string{"Bearer:"}},
		{"the word undefined", BearerOpaque, []string{"Bearer undefined"}},
		{"a proxy's two", BearerOpaque, []string{"Basic eDp5", "Bearer ya29"}},
	} {
		s, kind := ParseBearer(x.h)
		if kind != x.want || s.ok != (kind == BearerOurs) {
			t.Errorf("%s: kind %d, want %d", x.name, kind, x.want)
		}
	}
	if s, _ := ParseBearer([]string{"bearer " + good}); s != parseSecret(good) {
		t.Error("another secret comes out")
	}
	for s, want := range map[string]bool{"access_token=" + good: true, "q=pulsus_sa_": false, "q=" + bad: false, "a=1&t=" + strings.ReplaceAll(good, "_", "%5F"): true, "": false} {
		if Misplaced(s) != want {
			t.Errorf("a token in another place: %v, want %v", !want, want)
		}
	}
}
