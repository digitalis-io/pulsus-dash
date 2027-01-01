package spec

// What changed between two versions of a board (SRF-023, ADR-0104), as facts that a client puts into words. The patch of the
// audit log goes by place, so that the first of ten panels removed reads as nine changed; these go by panel.

// ChangesVersion is the number of the rules of Changes. It goes up with every change of them: facts stored under another number are
// worked out again when they are read.
const ChangesVersion = 1

// What a Change is about, and what happened to it.
const (
	ChangeTitle    = "title"
	ChangePanel    = "panel"
	ChangeSection  = "section"
	ChangeVariable = "variable"
	ChangeLayout   = "layout"
	ChangeTime     = "time"
	ChangeRefresh  = "refresh"
	ChangeZone     = "zone"
	ChangeTags     = "tags"
	ChangeOther    = "other"

	DidAdd    = "added"
	DidRemove = "removed"
	DidChange = "changed"
)

// Change is one fact. All but What and Did are left out when empty, and the texts have at most 80 code points.
type Change struct {
	What string `json:"what"`
	Did  string `json:"did"`
	// ID is the panel's or section's in the newer board, in the older one when it was removed; Was its id in the older one if that was another.
	ID  string `json:"id,omitempty"`
	Was string `json:"was,omitempty"`
	// Name is the title of the panel or section, or the label of the variable, else its name: in the newer board, or in the older one when it was removed.
	Name string `json:"name,omitempty"`
	// From and To are the titles, the kinds, the refreshes, the zones, or the two ends of the times with a space between.
	From string `json:"from,omitempty"`
	To   string `json:"to,omitempty"`
	// Parts are what changed of a panel (panelPartOrder); of a section title, open or order; of the variables order.
	Parts []string `json:"parts,omitempty"`
	// N is how many panels were moved or resized, or how many tags were put on or taken off.
	N int `json:"n,omitempty"`
}

// ChangeList is the facts of one save, and how many more there are than it holds.
type ChangeList struct {
	Items []Change `json:"items"`
	More  int      `json:"more"`
}

// Changes is what changed from one board to another.
func Changes(_, _ Board) ChangeList { return ChangeList{} }

// AllChanges is Changes without the cut.
func AllChanges(_, _ Board) []Change { return nil }

// Encode is l as a version keeps it.
func (l ChangeList) Encode() ([]byte, error) { return nil, nil }

// DecodeChanges reads what Encode wrote; false for none, or for facts of other rules.
func DecodeChanges(_ []byte) (ChangeList, bool) { return ChangeList{}, false }
