package notify

import "github.com/digitalis-io/pulsus-dash/server/internal/secrets"

// ClassifyContentType maps a raw Content-Type header to its class; only the class leaves the
// send (the header's text can echo anything). It is the secret store's ContentKindOf, so the
// delivery rows and the test send (T16-028) use one enum.
func ClassifyContentType(header string) ContentTypeClass {
	return ContentTypeClass(secrets.ContentKindOf(header))
}
