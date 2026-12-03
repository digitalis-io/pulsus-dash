package secrets

type Op uint8

const (
	OpKeep Op = iota
	OpSet
	OpClear
)

type Input struct {
	op    Op
	value []byte
}

func (in Input) Op() Op                        { return in.op }
func (in *Input) UnmarshalJSON(b []byte) error { return nil }
