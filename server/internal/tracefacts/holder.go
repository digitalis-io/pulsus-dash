package tracefacts

const (
	namedShare  = 0.25
	unsureShare = 0.5
)

func Holder[K comparable](path []Stretch, who func(step int32) K) (longest K, share float64, ok bool) {
	return
}
