package traces

import (
	"regexp"
)

type Steps struct {
	text  string
	at    int
	inner string
	sets  int
	made  bool
}

var harmless = append([]string{"select", "topk", "bottomk", "with"}, metricFuncs...)

func StepsOf(p Planned) (r0 Steps, r1 *PlanError) { return }

func stagesOnly(text string) (r0 bool) { return }

func skipSpace(text string, i int) (r0 int) { return }

func (s Steps) Several() (r0 bool) { return }

func (s Steps) Countable() (r0 *PlanError) { return }

type Asked struct {
	Query string

	at, from, n int
}

func (a Asked) InPlan(sentByte int) (r0 int, r1 bool) { return }

func (s Steps) Then(stages string) (r0 Asked) { return }

func (s Steps) With(more, stages string) (r0 Asked) { return }

const first = "nestedSetParent<0"

func (s Steps) AllSteps() (r0 Steps, r1 bool) { return }

func conjuncts(text string) (r0 []string) { return }

var plainKey = regexp.MustCompile(`^[A-Za-z_][0-9A-Za-z_]*(\.[0-9A-Za-z_]+)*$`)

func (a Attribute) Text() (r0 string) { return }

func (a Attribute) Named(label string) (r0 bool) { return }

func Texts(as []Attribute) (r0 string) { return }

func Duration(ns int64) (r0 string) { return }

func OfIDs(ids []string, as []Attribute) (r0 string) { return }

func IDsPerRead(as []Attribute, most int) (r0 int) { return }
