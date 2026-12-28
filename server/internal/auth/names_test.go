package auth

import "testing"

// A name in which nothing shows is none, whoever gives it to whom; characters like that beside others are let be (#923's review, 9).
func TestNamesShow(t *testing.T) {
	for what, s := range map[string]string{"a Hangul filler": "\u3164", "a half-width one": "\uffa0", "an empty Braille pattern": "\u2800", "several, with blanks": "\u3164 \u2800 \u115f", "a joiner": "\u034f", "a variation selector": "\ufe0f"} {
		if _, err := normalName(s); err == nil {
			t.Errorf("a person is called %s", what)
		}
		if _, err := visibleName(s, 100, ErrAccountName); err == nil {
			t.Errorf("an account is called %s", what)
		}
	}
	for _, s := range []string{"terraform", "한글\u3164이름", "Łucja", "名前", "❤\ufe0f", "-", "⠁\u2800"} {
		if got, err := normalName(s); err != nil || got == "" {
			t.Errorf("%q is refused: %v", s, err)
		}
	}
}
