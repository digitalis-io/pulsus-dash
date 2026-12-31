package spec

import (
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

// Message keys of a saved query's spec (SRF-083). SavedQueryInvalid is also that of any other member of the wrong shape.
const (
	SavedQueryInvalid = "savedQueries.schema.invalid"
)

// SavedQuery is what a saved query holds: what the address of a query page says, in named fields.
type SavedQuery struct {
	Lang    string               `json:"lang"`
	Queries []SavedQueryText     `json:"queries"`
	Filters []labelfilter.Filter `json:"filters,omitempty"`
	Chart   *SavedQueryChart     `json:"chart,omitempty"`
	Lines   *SavedQueryLines     `json:"lines,omitempty"`
}

// SavedQueryText is one query. Rate, absent as true, and Hidden are a PromQL query's.
type SavedQueryText struct {
	Ref    string `json:"ref"`
	Text   string `json:"text"`
	Rate   *bool  `json:"rate,omitempty"`
	Hidden *bool  `json:"hidden,omitempty"`
}

// SavedQueryChart is how PromQL is drawn: the kind, how a top chooses its series, an earlier time beside the present, a line at a limit.
type SavedQueryChart struct {
	Vis     *string  `json:"vis,omitempty"`
	RankBy  *string  `json:"rankBy,omitempty"`
	Compare *string  `json:"compare,omitempty"`
	Limit   *float64 `json:"limit,omitempty"`
}

// SavedQueryLines is how the lines of LogQL are shown.
type SavedQueryLines struct {
	Order    *string `json:"order,omitempty"`
	Dedupe   *string `json:"dedupe,omitempty"`
	View     *string `json:"view,omitempty"`
	Baseline *string `json:"baseline,omitempty"`
}

// ParseSavedQuery reads and checks a saved query's spec. Not built yet.
func ParseSavedQuery([]byte) (SavedQuery, *FieldError) { return SavedQuery{}, nil }

// StoredSavedQuery reads a spec that was stored. Not built yet.
func StoredSavedQuery([]byte) (SavedQuery, error) { return SavedQuery{}, errors.New("not built yet") }
