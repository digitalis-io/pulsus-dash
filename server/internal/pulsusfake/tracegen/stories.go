package tracegen

import (
	"fmt"
	"time"
)

// Names are the traces that have a name, each with an id of its own (ID).
var Names = []string{"typical", "wide", "deep", "broken", "plain", "other", "over", "quick"}

// namedAt is when the named traces begin.
var namedAt = time.Date(2026, 1, 1, 12, 5, 0, 0, time.UTC).UnixNano()

// ID is the trace id of a named trace.
func ID(name string) string {
	for i, n := range Names {
		if n == name {
			return fmt.Sprintf("7ace%028x", i+1)
		}
	}
	return ""
}

// Named makes a named trace.
//
//   - typical: a request of 2.84 s with 66 steps in 8 places; three attempts wait for a connection
//   - wide: 100,000 steps
//   - deep: 5,000 steps, each inside the one before
//   - broken: a parent that is missing, a ring, an id twice, a clock that differs, a step that still
//     runs, one that outlives its parent
//   - plain: nothing but names and times
//   - other: told apart by something that isn't a service
//   - over: more than 256 MB and 250,000 steps
//   - quick: the request of typical on a good day, 818 ms; one attempt, nothing fails
func Named(name string) (Trace, bool) { return tell(name, ID(name), namedAt) }

// tell makes the named trace with an id of its own, from start on.
func tell(name, id string, start int64) (Trace, bool) {
	switch name {
	case "typical":
		s := newStory(start, 4)
		checkout(s, true, "eu-west")
		return s.trace(id), true
	case "quick":
		s := newStory(start, 8)
		checkout(s, false, "eu-west")
		return s.trace(id), true
	case "wide":
		return wide(id, start), true
	case "deep":
		return deep(id, start), true
	case "broken":
		return broken(id, start), true
	case "plain":
		return plain(id, start), true
	case "other":
		return other(id, start), true
	case "over":
		return over(id, start), true
	}
	return Trace{}, false
}

// shop declares the places of the made-up shop. Only some report a version, as in real life.
func shop(s *story, region string) {
	for _, p := range []string{"edge", "checkout", "cart", "pricing", "inventory", "payments", "fraud", "orders"} {
		a := []Attr{{"service.name", mark + p}, {"k8s.pod.name", mark + p + "-7d9f-x2k4q"}, {"cloud.region", region}}
		if p == "fraud" {
			a = append(a, Attr{"service.version", "2.31.0"})
		}
		s.in(p, a...)
	}
}

// checkout is a request to pay. When slow, the fraud check has no free connection: three attempts
// time out and the payment goes on by fixed rules. Else the first attempt answers after 38 ms.
func checkout(s *story, slow bool, region string) {
	shop(s, region)
	// The attempts to reach the fraud check.
	type attempt struct{ from, to float64 }
	// Without the wait, all that follows the fraud check is 2,022 ms earlier.
	tries, late := []attempt{{444, 482}}, -2022.0
	if slow {
		tries, late = []attempt{{444, 1048}, {1128, 1732}, {1892, 2496}}, 0
	}
	sql := func(text string) []Attr { return []Attr{{"db.system", "postgresql"}, {"db.statement", text}} }
	kv := Attr{"db.system", "redis"}

	root := s.step(-1, "edge", "POST /checkout", kindServer, 0, 2840+late, Attr{"http.request.method", "POST"},
		Attr{"http.response.status_code", int64(200)}, Attr{"payment.method", "card"})
	s.step(root, "edge", "verify session", kindInternal, 4, 22)
	s.step(root, "edge", "rate limit", kindInternal, 22, 25)
	c := s.step(root, "checkout", "POST /checkout", kindServer, 30, 2828+late)
	s.step(c, "checkout", "validate", kindInternal, 32, 41)
	k := s.step(c, "cart", "GET /cart/{id}", kindServer, 44, 96)
	s.step(k, "cart", "redis GET cart", kindClient, 48, 52, kv)
	h := s.step(k, "cart", "hydrate items", kindInternal, 53, 94, Attr{"items", int64(18)})
	s.step(h, "cart", "redis MGET items", kindClient, 56, 63, kv)
	q := s.step(c, "pricing", "POST /quote", kindServer, 100, 188)
	pl := s.step(q, "pricing", "load price list", kindInternal, 104, 131)
	s.step(pl, "pricing", "SELECT prices", kindClient, 106, 128, sql("SELECT sku, price FROM prices WHERE sku = ANY($1)")...)
	ap := s.step(q, "pricing", "apply promotions", kindInternal, 132, 170)
	s.step(ap, "pricing", "redis GET promotions", kindClient, 134, 138, kv)
	s.step(q, "pricing", "calculate tax", kindInternal, 171, 184)
	v := s.step(c, "inventory", "POST /reserve", kindServer, 100, 402)
	s.step(v, "inventory", "BEGIN", kindClient, 104, 107, sql("BEGIN")...)
	y := 110.0
	for range 18 {
		d := 12.5 + s.rng.Float64()*1.7
		s.step(v, "inventory", "SELECT stock", kindClient, y, y+d, append(sql("SELECT qty FROM stock WHERE sku = $1"), Attr{"db.rows", int64(1)})...)
		y += d + 1.1
	}
	s.step(v, "inventory", "COMMIT", kindClient, 388, 398, sql("COMMIT")...)

	p := s.step(c, "payments", "POST /authorize", kindServer, 412, 2674+late)
	la := s.step(p, "payments", "load account", kindInternal, 416, 436)
	s.step(la, "payments", "SELECT account", kindClient, 418, 433, sql("SELECT * FROM accounts WHERE id = $1")...)
	rc := s.step(p, "payments", "risk check", kindInternal, 440, 2508+late)
	for i, t := range tries {
		a := s.step(rc, "payments", "call fraud /score", kindClient, t.from, t.to, Attr{"attempt", int64(i + 1)}, Attr{"timeout_ms", int64(600)})
		f := s.step(a, "fraud", "POST /score", kindServer, t.from+4, t.to-1)
		s.step(f, "fraud", "parse request", kindInternal, t.from+5, t.from+8)
		l := s.step(f, "fraud", "load features", kindInternal, t.from+9, t.to-3)
		w := s.step(l, "fraud", "wait for connection", kindInternal, t.from+11, t.to-4, Attr{"pool", "features"}, Attr{"pool.size", int64(40)})
		if !slow {
			s.spans[w].End = s.at(t.from + 12)
			continue
		}
		waiting := int64(212 + i*31)
		s.fail(w, "connection pool exhausted, 40 of 40 in use", Attr{"pool.waiting", waiting})
		s.event(w, t.from+12, "pool is full", Attr{"waiting", waiting})
		s.event(w, t.to-4, "exception", Attr{"exception.type", "TimeoutError"}, Attr{"exception.message", "no connection from pool features within 589 ms"})
		s.fail(l, "no connection")
		s.fail(f, "no connection")
		s.fail(a, "deadline exceeded")
	}
	if slow {
		fb := s.step(rc, "payments", "decide by fixed rules", kindInternal, 2498, 2506)
		s.event(fb, 2499, "fraud check unavailable")
	}
	ch := s.step(p, "payments", "charge card", kindInternal, 2512+late, 2668+late)
	s.step(ch, "payments", "POST card network", kindClient, 2516+late, 2664+late, Attr{"server.address", "cards.example"})
	o := s.step(c, "orders", "POST /orders", kindServer, 2680+late, 2796+late)
	s.step(o, "orders", "INSERT order", kindClient, 2684+late, 2700+late, sql("INSERT INTO orders VALUES ($1, $2)")...)
	s.step(o, "orders", "INSERT lines", kindClient, 2701+late, 2722+late, sql("INSERT INTO order_lines SELECT * FROM unnest($1)")...)
	s.step(o, "orders", "publish order.created", kindProducer, 2724+late, 2731+late, Attr{"messaging.system", "kafka"})
	s.step(o, "orders", "SELECT totals", kindClient, 2734+late, 2756+late, sql("SELECT sum(total) FROM orders WHERE account = $1")...)
	s.step(o, "orders", "COMMIT", kindClient, 2759+late, 2792+late, sql("COMMIT")...)
	s.step(c, "cart", "clear cart", kindServer, 2690+late, 2744+late)
	s.step(c, "checkout", "render receipt", kindInternal, 2800+late, 2822+late)
}

// browse is a short request that reads: a cart or a search. Some fail.
func browse(s *story, name, place, region string, failed bool) {
	shop(s, region)
	took := 18 + s.rng.Float64()*60
	root := s.step(-1, "edge", name, kindServer, 0, took+6, Attr{"http.request.method", "GET"})
	s.step(root, "edge", "verify session", kindInternal, 1, 3)
	call := s.step(root, "edge", "call "+place, kindClient, 3, took+4)
	in := s.step(call, place, name, kindServer, 4, took+3)
	read := s.step(in, place, "SELECT "+place, kindClient, 5, took, Attr{"db.system", "postgresql"})
	status := int64(200)
	if failed {
		status = 500
		for _, n := range []int{root, call, in, read} {
			s.fail(n, "relation is locked")
		}
	}
	s.spans[root].Attrs = append(s.spans[root].Attrs, Attr{"http.response.status_code", status})
}

// plain has names and times, and nothing else.
func plain(id string, start int64) Trace {
	s := newStory(start, 5)
	s.in("", []Attr(nil)...)
	r := s.step(-1, "", "nightly report", 0, 0, 900)
	s.step(r, "", "read", 0, 10, 420)
	w := s.step(r, "", "compute", 0, 430, 800)
	for i := range 8 {
		s.step(w, "", "page", 0, 432+float64(i)*45, 470+float64(i)*45)
	}
	s.step(r, "", "write", 0, 805, 890)
	return s.trace(id)
}

// other is a parcel in a warehouse: what changes at a remote call is the hall, and nothing names a service.
func other(id string, start int64) Trace {
	s := newStory(start, 6)
	for _, h := range []string{"gate", "sorting", "packing", "ramp"} {
		s.in(h, Attr{"hall", mark + h}, Attr{"site", "north"}, Attr{"robot.firmware", "4.2"})
	}
	r := s.step(-1, "gate", "parcel 4711", kindServer, 0, 9400)
	s.step(r, "gate", "read label", kindInternal, 20, 260)
	at := 300.0
	for _, leg := range []struct {
		hall, work string
		took       float64
	}{{"sorting", "find lane", 1900}, {"packing", "wrap", 5200}, {"ramp", "load", 1700}} {
		c := s.step(r, "gate", "hand over", kindClient, at, at+leg.took+40)
		w := s.step(c, leg.hall, "take over", kindServer, at+20, at+leg.took+20)
		s.step(w, leg.hall, leg.work, kindInternal, at+60, at+leg.took)
		at += leg.took + 60
	}
	return s.trace(id)
}

// broken has what goes wrong with real traces.
func broken(id string, start int64) Trace {
	s := newStory(start, 7)
	shop(s, "eu-west")
	r := s.step(-1, "edge", "GET /cart", kindServer, 0, 500)
	c := s.step(r, "cart", "GET /cart", kindServer, 10, 480)
	// The parent wasn't received.
	lost := s.step(r, "pricing", "POST /quote", kindServer, 60, 120)
	s.spans[lost].Parent = "00000000deadbeef"
	s.step(lost, "pricing", "SELECT prices", kindClient, 70, 110)
	// Two that name each other as parent.
	a := s.step(c, "cart", "ring one", kindInternal, 130, 180)
	b := s.step(a, "cart", "ring two", kindInternal, 135, 170)
	s.spans[a].Parent = s.spans[b].ID
	// One id twice.
	d := s.step(c, "cart", "hydrate items", kindInternal, 190, 240)
	e := s.step(c, "cart", "hydrate items again", kindInternal, 245, 260)
	s.spans[e].ID = s.spans[d].ID
	s.step(d, "cart", "redis MGET items", kindClient, 200, 230)
	// A clock that is 25 ms behind: the child begins before its parent.
	k := s.step(c, "cart", "call inventory", kindClient, 270, 330)
	s.step(k, "inventory", "GET /stock", kindServer, 245, 300)
	// Work that goes on after the answer, and a step that hasn't ended.
	pub := s.step(c, "cart", "publish cart.read", kindProducer, 340, 350)
	s.step(pub, "orders", "count reads", kindInternal, 345, 760)
	run := s.step(c, "cart", "warm cache", kindInternal, 360, 361)
	s.spans[run].End = 0
	return s.trace(id)
}
