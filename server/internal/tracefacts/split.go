package tracefacts

const (
	MaxSplitValues = 24

	SplitCoverage = 0.9
)

type Splits struct {
	most   int
	steps  int
	calls  [2]int
	each   []splitCount
	values []int32
}

type splitCount struct {
	known   map[string]int32
	long    int
	steps   int
	changes [2]int
	out     bool
}

func NewSplits(n, most int) (r0 *Splits) { return }

func (s *Splits) Add(t *Tree, text func(k int, i int32) (string, bool)) {}

func (t *Tree) remote(i int32) (r0 int) { return }

type Split struct {
	At       int
	Values   int
	Coverage float64
	Score    float64
	long     int
}

func (s *Splits) Steps() (r0 int) { return }

func (s *Splits) Best(name func(k int) string) (r0 []Split) { return }

func (a Split) Compare(b Split, nameA, nameB string) (r0 int) { return }

func (s *Splits) Of(k int) (r0 Split) { return }

func share(n, of int) (r0 float64) { return }
