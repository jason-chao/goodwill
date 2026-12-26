package dashboard

import (
	"fmt"
	"html/template"
	"math"
	"strconv"
	"strings"
)

var funcs = template.FuncMap{
	"num":   formatInt,
	"float": formatFloat,
	"join":  strings.Join,
	"lower": strings.ToLower,
	// The width of a row's bar; a sliver is kept so that the row is seen to have one.
	"width":  func(p float64) template.CSS { return template.CSS(fmt.Sprintf("width:%.1f%%", math.Max(0.6, p))) },
	"height": func(p float64) template.CSS { return template.CSS(fmt.Sprintf("height:%.1f%%", p)) },
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

// formatInt adds thousands separators: 12345 becomes "12,345".
func formatInt(n int64) string {
	s := strconv.FormatInt(n, 10)
	neg := strings.HasPrefix(s, "-")
	s = strings.TrimPrefix(s, "-")
	var b strings.Builder
	for i, c := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteRune(c)
	}
	if neg {
		return "-" + b.String()
	}
	return b.String()
}

// formatFloat shows whole numbers without decimals and others with up to two.
func formatFloat(f float64) string {
	if f == math.Trunc(f) && math.Abs(f) < 1e15 {
		return formatInt(int64(f))
	}
	whole := math.Trunc(f)
	frac := strings.TrimRight(strings.TrimPrefix(strconv.FormatFloat(math.Abs(f-whole), 'f', 2, 64), "0"), "0")
	return formatInt(int64(whole)) + strings.TrimSuffix(frac, ".")
}

// formatDuration renders seconds as "45s", "3m 05s" or "1h 02m".
func formatDuration(seconds float64) string {
	s := int(seconds + 0.5)
	switch {
	case s < 60:
		return fmt.Sprintf("%ds", s)
	case s < 3600:
		return fmt.Sprintf("%dm %02ds", s/60, s%60)
	}
	return fmt.Sprintf("%dh %02dm", s/3600, s%3600/60)
}
