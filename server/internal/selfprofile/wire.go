package selfprofile

import "errors"

const (
	maxSamples = 16_000
	maxEncoded = 4 << 20
	restName   = "other"
)

type valueType struct{ typ, unit string }

type function struct{ name string }

type line struct {
	fn *function
	no int64
}

type location struct {
	addr  uint64
	lines []line
}

type sample struct {
	stack  []*location
	values []int64
}

type profile struct {
	types                       []valueType
	samples                     []*sample
	periodType                  valueType
	period, timeNanos, duration int64
}

type totals map[string][]int64

func decode([]byte) (*profile, error)                 { return nil, errors.New("not built") }
func parse([]byte) (*profile, error)                  { return nil, errors.New("not built") }
func (s *sample) key() string                         { return "" }
func (p *profile) since(totals, func(valueType) bool) {}
func (p *profile) cut(int)                            {}
func (p *profile) encode() ([]byte, error)            { return nil, errors.New("not built") }
func (p *profile) marshal() []byte                    { return nil }
