package gateway

import "time"

const (
	countedAgeLong  = 5 * time.Minute
	countedOfTenant = 8 << 20
	countedOfAll    = 16 << 20
)

type fieldsCounted struct{}
type kindsCounted struct{}
type kindsJudged struct{}
