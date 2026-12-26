package dashboard

import (
	"fmt"
	"html/template"
	"math"
	"strings"
	"time"

	"github.com/jason-chao/goodwill/go/internal/store"
)

// measureInfo says how a headline number is named and coloured.
type measureInfo struct {
	Label, Unit, Colour string
}

var measureInfos = map[string]measureInfo{
	"visitors": {"Visitors", "visitors", "blue"},
	"visits":   {"Visits", "visits", "ink"},
	"views":    {"Page views", "page views", "red"},
	"bounce":   {"Bounce rate", "bounce rate", "mid"},
	"duration": {"Visit duration", "visit duration", "mid"},
}

// measureOf is the value of a measure for some stretch of time, as a plain
// number: a count, a percentage, or seconds.
func measureOf(m string, s store.Stats) int64 {
	switch m {
	case "visits":
		return s.Visits
	case "views":
		return s.Views
	case "bounce":
		return int64(math.Round(s.BounceRate() * 100))
	case "duration":
		return int64(math.Round(s.AvgDuration()))
	}
	return s.Visitors
}

func showMeasure(m string, v int64) string {
	switch m {
	case "bounce":
		return itoa(v) + "%"
	case "duration":
		return formatDuration(float64(v))
	}
	return formatInt(v)
}

// needsVisits reports whether a measure needs visits counted per bucket,
// beyond views and visitors.
func needsVisits(m string) bool { return m == "visits" || m == "bounce" || m == "duration" }

// tile is one headline number with its change from the previous period.
type tile struct {
	Label  string
	Value  string
	Colour string
	Change string // "up 27%", "down 1 point", "no change", or "" when there is nothing to compare with
	Dir    string // "up", "down" or "flat"
	// Verdict is said beside the change where the direction alone would
	// mislead: more bounces are worse, longer visits better.
	Verdict string
	URL     string
	Chosen  bool
}

func delta(cur, prev float64, upIsGood bool) (string, string, bool) {
	if prev == 0 {
		return "", "flat", true
	}
	change := (cur - prev) / prev * 100
	switch {
	case change >= 0.5:
		return fmt.Sprintf("%.0f%%", change), "up", upIsGood
	case change <= -0.5:
		return fmt.Sprintf("%.0f%%", -change), "down", !upIsGood
	}
	return "0%", "flat", true
}

// pointsChange is the change in the bounce rate, in percentage points: from
// 40% to 41% is "up 1 point", not "up 2%", which would be a percentage of a
// percentage.
func pointsChange(cur, prev store.Stats) (string, string) {
	if prev.Visits == 0 {
		return "", "flat"
	}
	points := measureOf("bounce", cur) - measureOf("bounce", prev)
	if points == 0 {
		return "no change", "flat"
	}
	dir, n, unit := "up", points, "points"
	if points < 0 {
		dir, n = "down", -points
	}
	if n == 1 {
		unit = "point"
	}
	return dir + " " + itoa(n) + " " + unit, dir
}

func tiles(site *store.Site, v view, cur, prev store.Stats) []tile {
	base := "/sites/" + itoa(site.ID)
	mk := func(key, colour string, c, p float64, verdicts, upIsGood bool) tile {
		var text, dir string
		if key == "bounce" {
			text, dir = pointsChange(cur, prev)
		} else {
			var d string
			d, dir, _ = delta(c, p, upIsGood)
			switch {
			case d == "":
			case dir == "flat":
				text = "no change"
			default:
				text = dir + " " + d
			}
		}
		verdict := ""
		if verdicts && dir != "flat" {
			verdict = "worse"
			if (dir == "up") == upIsGood {
				verdict = "better"
			}
		}
		return tile{
			Label: measureInfos[key].Label, Value: showMeasure(key, measureOf(key, cur)), Colour: colour,
			Change: text, Dir: dir, Verdict: verdict,
			URL: base + "?" + v.query(change{Measure: key}), Chosen: v.Measure == key,
		}
	}
	return []tile{
		mk("visitors", "blue", float64(cur.Visitors), float64(prev.Visitors), false, true),
		mk("visits", "ink", float64(cur.Visits), float64(prev.Visits), false, true),
		mk("views", "red", float64(cur.Views), float64(prev.Views), false, true),
		mk("bounce", "neutral", cur.BounceRate(), prev.BounceRate(), true, false),
		mk("duration", "neutral", cur.AvgDuration(), prev.AvgDuration(), true, true),
	}
}

// span is the length of a period in words: "30 days", "day".
func span(p period) string {
	if n := p.days(); n > 1 {
		return itoa(int64(n)) + " days"
	}
	return "day"
}

func clock(t time.Time, loc *time.Location) string { return t.In(loc).Format("15:04") }

// compareNote is the line under the tiles: what the changes are measured
// against, and how visitors add up over a period longer than they are
// recognised for.
func compareNote(site *store.Site, p period, now time.Time) string {
	loc := p.Start.Location()
	var note string
	switch {
	case !p.running(now):
		note = "Changes are against the " + span(p) + " before."
	case p.days() == 1:
		note = "Changes are for so far today against yesterday up to " + clock(now, loc) + "."
	default:
		note = "Today is still running, so changes compare these " + span(p) + " up to " + clock(now, loc) +
			" with the " + span(p) + " before up to the same time on their last day."
	}
	if salt := saltNote(site, p); salt != "" {
		note += " " + salt
	}
	return note
}

// ---- The chart ----

// bkey names a bucket the way the store does: the local day, and the hour or
// -1. A month is its first day with the day of the month left at zero.
type bkey struct{ day, hour int }

// slot is one bar's place in time.
type slot struct {
	key   bkey
	start time.Time
	label string
	tick  string
}

func slots(p period, bucket string) []slot {
	var out []slot
	loc := p.Start.Location()
	switch bucket {
	case "hour":
		many := p.days() > 1
		for t := p.Start; t.Before(p.End); t = t.Add(time.Hour) {
			hours := t.Format("15:00") + " to " + t.Add(time.Hour).Format("15:00")
			label := hours
			if many {
				label = t.Format("Mon 2 Jan") + ", " + hours
			}
			out = append(out, slot{bkey{dayKey(t), t.Hour()}, t, label, t.Format("15:00")})
		}
	case "day":
		for t := p.Start; t.Before(p.End); t = t.AddDate(0, 0, 1) {
			out = append(out, slot{bkey{dayKey(t), -1}, t, t.Format("Mon 2 Jan"), t.Format("2 Jan")})
		}
	default:
		last := p.lastDay()
		for y, m := p.Start.Year(), p.Start.Month(); y < last.Year() || (y == last.Year() && m <= last.Month()); {
			start := time.Date(y, m, 1, 0, 0, 0, 0, loc)
			if start.Before(p.Start) {
				start = p.Start
			}
			out = append(out, slot{bkey{y*10000 + int(m)*100, -1}, start, start.Format("Jan 2006"), start.Format("Jan")})
			if m == time.December {
				y, m = y+1, time.January
			} else {
				m++
			}
		}
	}
	return out
}

// readMeasures reads the figures of each bucket of a period that has
// something in it, up to until. Views and visitors per hour or day come from
// one query; months, and the measures that count visits, are read a bucket at
// a time.
func (s *Server) readMeasures(siteID int64, filters []store.Filter, p period, visits bool, until time.Time) (map[bkey]store.Stats, error) {
	bucket := p.bucket()
	out := map[bkey]store.Stats{}
	if until.After(p.End) {
		until = p.End
	}
	if !until.After(p.Start) {
		return out, nil
	}
	if bucket != "month" && !visits {
		q := p.query(siteID, filters)
		q.To = until.Unix()
		points, err := s.store.Series(q, bucket == "hour")
		if err != nil {
			return nil, err
		}
		for _, pt := range points {
			out[bkey{pt.Day, pt.Hour}] = store.Stats{Views: pt.Views, Visitors: pt.Visitors}
		}
		return out, nil
	}
	all := slots(p, bucket)
	for i, sl := range all {
		end := p.End
		if i+1 < len(all) {
			end = all[i+1].start
		}
		if end.After(until) {
			end = until
		}
		if !sl.start.Before(end) {
			break
		}
		st, err := s.store.Stats(store.Query{SiteID: siteID, From: sl.start.Unix(), To: end.Unix(), Filters: filters})
		if err != nil {
			return nil, err
		}
		out[sl.key] = st
	}
	return out, nil
}

// box is a rectangle of the chart. Every measure is a percentage, so the
// chart can be drawn without knowing how wide it will be shown.
type box struct {
	X, Y, W, H string
}

type chartSlot struct {
	X, W             string
	Label, Now, Prev string
}

type chartBar struct {
	box
	Partial bool
}

type yTick struct {
	Style template.CSS
	Y     string
	Label string
	Line  bool
}

type xTick struct {
	Class string
	Style template.CSS
	Label string
}

type chartRow struct {
	Label, Cur, Prev string
}

// chartView is the chart of the chosen measure, ready to be written out.
type chartView struct {
	Title        string
	Colour       string
	Fill         template.CSS // the colour, for the pattern of a bar still filling up
	Hatch        template.CSS
	UnitColumn   string
	MeasureLabel string
	PrevLabel    string
	PrevWord     string
	PartialLabel string // "Today so far"; empty when every bar is complete
	Hint         string
	YTicks       []yTick
	XTicks       []xTick
	Slots        []chartSlot
	PrevBars     []box
	CurBars      []chartBar
	// Future is where the bars still to come begin, and what to write beside
	// the line that marks it.
	Future      bool
	FutureX     string
	FutureLabel string
	Rows        []chartRow
}

func pct(n float64) string { return fmt.Sprintf("%.3f%%", n) }

// niceStep is a whole step that puts at most four marks under max.
func niceStep(max float64) float64 {
	for scale := 1.0; ; scale *= 10 {
		for _, k := range []float64{1, 2, 2.5, 5} {
			step := k * scale
			if max/step <= 4 && step == math.Trunc(step) {
				return step
			}
		}
	}
}

// scale gives the top of the chart and the marks up its side.
func scale(m string, max float64) (float64, []float64) {
	var step float64
	switch {
	case m == "bounce" && max > 50:
		step = 25
	case m == "bounce":
		step = 10
	case m == "duration" && max <= 240:
		step = 60
	case m == "duration":
		step = niceStep(max/60) * 60
	default:
		step = niceStep(math.Max(max, 4))
	}
	top := math.Max(step, math.Ceil(max/step)*step)
	var ticks []float64
	for v := 0.0; v <= top+step/1000; v += step {
		ticks = append(ticks, v)
	}
	return top, ticks
}

func tickLabel(m string, v float64) string {
	if m != "duration" {
		return showMeasure(m, int64(v))
	}
	switch {
	case v >= 3600 && math.Mod(v, 3600) == 0:
		return fmt.Sprintf("%.0fh", v/3600)
	case v >= 3600:
		return fmt.Sprintf("%.1fh", v/3600)
	}
	return fmt.Sprintf("%.0fm", v/60)
}

func lowerFirst(s string) string {
	if s == "" {
		return s
	}
	return strings.ToLower(s[:1]) + s[1:]
}

// buildChart puts the figures of this period and the one before into bars.
// cur and prev hold the buckets that have something in them; every other
// bucket of the period is drawn empty, and those that have not begun are left
// blank rather than drawn as nothing.
func buildChart(p period, measure string, now time.Time, cur, prev map[bkey]store.Stats) chartView {
	bucket, before, live := p.bucket(), p.previous(), p.running(now)
	loc := p.Start.Location()
	nowSlots, prevSlots := slots(p, bucket), slots(before, bucket)
	cut := before.End
	if live {
		cut = cutOfPrevious(p, now)
	}
	info := measureInfos[measure]

	prevLabel := span(p) + " before"
	if p.days() == 1 {
		switch {
		case p.Key == "today" && live:
			prevLabel = "Yesterday, up to " + clock(now, loc)
		case p.Key == "today":
			prevLabel = "Yesterday"
		default:
			prevLabel = "The day before"
		}
	}
	c := chartView{
		Title: info.Label + " per " + bucket, Colour: info.Colour,
		Fill:         template.CSS("fill:var(--" + info.Colour + ")"),
		Hatch:        template.CSS("fill:url(#h-" + info.Colour + ")"),
		UnitColumn:   strings.ToUpper(bucket[:1]) + bucket[1:],
		MeasureLabel: info.Label, PrevLabel: prevLabel, PrevWord: lowerFirst(prevLabel),
	}

	type bar struct {
		cur, prev       int64
		hasCur, hasPrev bool
		partial         bool
	}
	n := len(nowSlots)
	bars := make([]bar, n)
	width := 100 / float64(n)
	future := -1
	var max int64
	for i, sl := range nowSlots {
		next := p.End
		if i+1 < n {
			next = nowSlots[i+1].start
		}
		b := bar{hasCur: !sl.start.After(now)}
		b.partial = live && b.hasCur && now.Before(next)
		if !b.hasCur && future < 0 {
			future = i
		}
		m := cur[sl.key]
		label := sl.label
		if b.partial {
			switch bucket {
			case "hour":
				c.PartialLabel = "This hour so far"
				label = label[:strings.LastIndex(label, " to ")] + " to " + clock(now, loc) + " (this hour, so far)"
			case "day":
				c.PartialLabel = "Today so far"
				label += " (today, so far)"
			default:
				c.PartialLabel = "This month so far"
				label += " (this month, so far)"
			}
		}
		row := chartRow{Label: label, Cur: "still to come"}
		readout := "still to come"
		if b.hasCur {
			b.cur = measureOf(measure, m)
			row.Cur = showMeasure(measure, b.cur)
			parts := []string{row.Cur + " " + info.Unit}
			if measure != "visitors" {
				parts = append(parts, formatInt(m.Visitors)+" visitors")
			}
			if measure != "views" {
				parts = append(parts, formatInt(m.Views)+" page views")
			}
			readout = strings.Join(parts, " · ")
		}
		prevReadout := ""
		if i < len(prevSlots) && prevSlots[i].start.Before(cut) {
			b.hasPrev, b.prev = true, measureOf(measure, prev[prevSlots[i].key])
			row.Prev = showMeasure(measure, b.prev)
			prevReadout = c.PrevWord + ": " + row.Prev
		}
		if b.cur > max {
			max = b.cur
		}
		if b.prev > max {
			max = b.prev
		}
		bars[i] = b
		c.Rows = append(c.Rows, row)
		c.Slots = append(c.Slots, chartSlot{pct(float64(i) * width), pct(width), label, readout, prevReadout})
	}

	top, ticks := scale(measure, float64(max))
	h := func(v float64) float64 { return v / top * 100 }
	for _, v := range ticks {
		y := pct(100 - h(v))
		c.YTicks = append(c.YTicks, yTick{template.CSS("top:" + y), y, tickLabel(measure, v), v > 0})
	}
	// The paler bar of the period before stands behind, nearly as wide as its
	// slot; this period's stands in front of it.
	back, front := 0.86, 0.52
	if n <= 16 {
		back = 0.94
	}
	for i, b := range bars {
		if b.hasPrev && b.prev > 0 {
			c.PrevBars = append(c.PrevBars, box{pct((float64(i) + (1-back)/2) * width), pct(100 - h(float64(b.prev))),
				pct(width * back), pct(h(float64(b.prev)))})
		}
		if b.hasCur && b.cur > 0 {
			c.CurBars = append(c.CurBars, chartBar{box{pct((float64(i) + (1-front)/2) * width), pct(100 - h(float64(b.cur))),
				pct(width * front), pct(h(float64(b.cur)))}, b.partial})
		}
	}
	if future > 0 {
		c.Future, c.FutureX = true, pct(float64(future)*width)
		if float64(future)*width < 80 {
			c.FutureLabel = "Still to come"
			if bucket == "hour" {
				c.FutureLabel = nowSlots[future].tick + " onwards: still to come"
			}
		}
	}

	tick := func(i int, label string, narrow, strong, end, isNow bool) {
		var class []string
		for _, w := range []struct {
			name string
			on   bool
		}{{"narrow", narrow}, {"strong", strong}, {"now", isNow}, {"end", end}} {
			if w.on {
				class = append(class, w.name)
			}
		}
		c.XTicks = append(c.XTicks, xTick{strings.Join(class, " "), template.CSS("left:" + pct((float64(i)+0.5)*width)), label})
	}
	lastPartial := n > 0 && bars[n-1].partial
	if bucket == "hour" {
		every := 6
		if n > 25 {
			every = 12
		}
		for i, sl := range nowSlots {
			switch {
			case bars[i].partial:
				tick(i, "now", true, true, i == n-1, true)
			case i%every == 0 || i == n-1:
				// Leave room around "now".
				if (i > 0 && bars[i-1].partial) || (i+1 < n && bars[i+1].partial) {
					continue
				}
				tick(i, sl.tick, i%(every*2) == 0 || i == n-1, false, i == n-1, false)
			}
		}
	} else {
		every := 14
		switch {
		case bucket == "month" || n <= 8:
			every = 1
		case n <= 16:
			every = 2
		case n <= 35:
			every = 7
		}
		shown := 0
		for i, sl := range nowSlots {
			if i == n-1 && lastPartial {
				label := sl.tick
				if bucket == "day" {
					label = "today"
				}
				tick(i, label, true, true, true, false)
				continue
			}
			if i%every != 0 {
				continue
			}
			// The last regular label gives way to "today" when the two would touch.
			if lastPartial && float64(n-1-i) < math.Max(1, float64(every)/2) {
				continue
			}
			tick(i, sl.tick, shown%2 == 0, false, i == n-1 && n > 8, false)
			shown++
		}
	}

	what := map[string]string{"hour": "an hour", "day": "a day", "month": "a month"}[bucket]
	c.Hint = rangeText(p, now) + ". Point at " + what + ", or use the arrow keys, for its values."
	if p.days() == 1 && live {
		c.Hint = "Today up to " + clock(now, loc) + ". Hours still to come are left blank. Point at an hour, or use the arrow keys, for its values."
	}
	return c
}

// ---- Right now, and the realtime page ----

type minuteBar struct {
	Label  string
	Count  int64
	Height float64 // percent of the tallest bar
	Last   bool    // the minute still running
}

func minuteBars(minutes map[int64]int64, now time.Time, loc *time.Location) (bars []minuteBar, peak, total int64) {
	current := now.Unix() / 60
	for m := current - 29; m <= current; m++ {
		n := minutes[m]
		if n > peak {
			peak = n
		}
		total += n
		bars = append(bars, minuteBar{Label: clock(time.Unix(m*60, 0), loc), Count: n, Last: m == current})
	}
	for i := range bars {
		if peak > 0 {
			bars[i].Height = float64(bars[i].Count) / float64(peak) * 100
		}
	}
	return bars, peak, total
}

// feedRow is one line of the realtime feed.
type feedRow struct {
	Time, What, Path, Country, Browser, Referrer, Network string
}

func (s *Server) realtimeView(site *store.Site) (map[string]any, error) {
	now, loc := s.Now(), site.Location()
	rt, err := s.store.Realtime(site.ID, now.Unix())
	if err != nil {
		return nil, err
	}
	bars, peak, total := minuteBars(rt.Minutes, now, loc)
	var feed []feedRow
	var credit *GeoCredit
	for _, r := range rt.Recent {
		row := feedRow{Time: time.Unix(r.TS, 0).In(loc).Format("15:04:05"), What: "Page view", Path: r.Path,
			Country: countryName(r.Country), Browser: r.Browser, Referrer: r.RefHost, Network: r.Network}
		if r.Kind == store.KindCustom {
			row.What = "Event: " + r.Name
		}
		if row.Referrer == "" {
			row.Referrer = "Direct"
		}
		if r.Country != "" && s.geo.Text != "" {
			credit = &s.geo
		}
		feed = append(feed, row)
	}
	return map[string]any{
		"Site": site, "Active": rt.Active, "Bars": bars, "Peak": peak, "Total": total, "Recent": feed,
		"GeoCredit": credit, "At": now.In(loc).Format("15:04:05"),
		"First": bars[0].Label, "Last": bars[len(bars)-1].Label,
	}, nil
}

// ---- The list of sites ----

const sparkDays = 14

type sparkBar struct {
	Height float64
	Last   bool
}

// siteCard is one site on the list: today's numbers and two weeks of page
// views, the last of them today's so far.
type siteCard struct {
	Site     *store.Site
	Visitors int64
	Views    int64
	Days     []sparkBar
	Total    int64
	Since    string
}

func (s *Server) siteCard(site *store.Site, now time.Time) (siteCard, error) {
	p := parsePeriod(map[string][]string{"period": {"today"}}, site.Location(), now)
	st, err := s.store.Stats(p.query(site.ID, nil))
	if err != nil {
		return siteCard{}, err
	}
	start := p.Start.AddDate(0, 0, -(sparkDays - 1))
	daily, err := s.store.DailyViews(site.ID, start.Unix())
	if err != nil {
		return siteCard{}, err
	}
	card := siteCard{Site: site, Visitors: st.Visitors, Views: st.Views, Since: start.Format("2 Jan")}
	counts := make([]int64, sparkDays)
	var peak int64
	for i := range counts {
		counts[i] = daily[dayKey(start.AddDate(0, 0, i))]
		card.Total += counts[i]
		if counts[i] > peak {
			peak = counts[i]
		}
	}
	for i, n := range counts {
		h := 3.0
		if peak > 0 {
			h = math.Max(3, float64(n)/float64(peak)*100)
		}
		card.Days = append(card.Days, sparkBar{h, i == sparkDays-1})
	}
	return card, nil
}

func dayKey(t time.Time) int {
	y, m, d := t.Date()
	return y*10000 + int(m)*100 + d
}
