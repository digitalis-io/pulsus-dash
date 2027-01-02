package selfprofile

import (
	"bytes"
	"context"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/url"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/pushto"
)

// ingestPath takes one pprof profile a request, as a form.
const ingestPath = "/api/profiles/v1/ingest"

// blockNames tell the source that a profile is of blocking: its values have the names of a lock profile's.
const blockNames = `{"contentions":{"display-name":"block_count"},"delay":{"display-name":"block_duration"}}`

// pusher sends profiles.
type pusher struct{ to *pushto.Client }

func newPusher(o Options) (*pusher, error) {
	to, err := pushto.New(pushto.Target{URL: o.URL, Tenant: o.Tenant, Database: o.Database, Credentials: o.Credentials}, ingestPath, url.Values{"name": {seriesName(o)}, "spyName": {"gospy"}}, maxPush)
	if err != nil {
		return nil, fmt.Errorf("self-telemetry: %w", err)
	}
	return &pusher{to: to}, nil
}

// seriesName is the service with its labels, in the form that the source reads: no quotes, so a sign of the form
// itself becomes "_".
func seriesName(o Options) string {
	clean := func(s string) string {
		s = strings.Map(func(r rune) rune {
			if r <= ' ' || r > '~' || strings.ContainsRune(",{}=\"", r) {
				return '_'
			}
			return r
		}, s)
		return s[:min(len(s), 200)]
	}
	var labels []string
	if o.Node != "" {
		labels = append(labels, "node="+clean(o.Node))
	}
	if o.Version != "" {
		labels = append(labels, "service_version="+clean(o.Version))
	}
	return Service + "{" + strings.Join(labels, ",") + "}"
}

// send sends one zipped profile. Its error names no address.
func (p *pusher) send(ctx context.Context, kind string, zipped []byte) error {
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	part := func(name string, data []byte) error {
		w, err := form.CreateFormFile(name, name)
		if err == nil {
			_, err = w.Write(data)
		}
		return err
	}
	if err := part("profile", zipped); err != nil {
		return err
	}
	if kind == "block" {
		if err := part("sample_type_config", []byte(blockNames)); err != nil {
			return err
		}
	}
	if err := form.Close(); err != nil {
		return err
	}
	a, err := p.to.Post(ctx, form.FormDataContentType(), body.Bytes(), http.Header{"X-Pulsus-Async": {"1"}}) // T06-018
	if err != nil && a.Status == 0 {                                                                         // what else it says doesn't matter here
		return err
	}
	if a.Status/100 != 2 {
		return fmt.Errorf("the source answers %d", a.Status)
	}
	return nil
}
