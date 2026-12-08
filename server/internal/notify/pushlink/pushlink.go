// Package pushlink is the compact Alert Lens link of a push (#630).
package pushlink

import (
	"errors"
	"time"
)

const (
	PushLimit   = 178
	TestReserve = 7
	MinParts    = 56
	MaxSuffix   = 74
	MaxBase     = PushLimit - TestReserve - MinParts - 1 - MaxSuffix
	RulesPage   = "/alerts/rules"
	maxMinute   = 36*36*36*36*36*36 - 1
)

var ErrBaseTooLong = errors.New("too long for push links (at most 40 characters)")

type Link struct {
	RuleUID  string
	FP       string
	From, To int64
}

func ForAlert(uid, fp string, startsAt time.Time, endsAt *time.Time, at time.Time) (Link, bool) {
	return Link{}, false
}

func (l Link) Path() string { return "" }

func Parse(uid, fp, win string) (Link, bool) { return Link{}, true }

func (l Link) Location() string { return "" }

func CheckBase(base string) error { return nil }
