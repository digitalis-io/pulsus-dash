package notify

import "testing"

// TestClassifyContentType: only the class of the receiver's Content-Type is kept.
func TestClassifyContentType(t *testing.T) {
	cases := map[string]ContentTypeClass{
		"application/json; charset=utf-8": ContentJSON,
		"application/problem+json":        ContentJSON,
		"text/plain":                      ContentText,
		"text/html":                       ContentHTML,
		"text/xml":                        ContentXML,
		"application/atom+xml":            ContentXML,
		"image/png":                       ContentOther,
		"bogus":                           ContentOther,
		"":                                ContentNone,
	}
	for in, want := range cases {
		if got := ClassifyContentType(in); got != want {
			t.Errorf("ClassifyContentType(%q) = %q, want %q", in, got, want)
		}
	}
}
