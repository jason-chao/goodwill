package dashboard

import (
	"net/url"
	"strings"

	"github.com/jason-chao/goodwill/go/internal/store"
)

const panelLimit = 10

type tabDef struct {
	Dim, Label string
}

// cardDef is one panel of breakdowns on the site page.
type cardDef struct {
	ID    string
	Title string
	Tabs  []tabDef
}

var cardDefs = []cardDef{
	{"pages", "Pages", []tabDef{{"path", "Pages"}, {"entry", "Entry pages"}}},
	{"sources", "Sources", []tabDef{{"referrer", "Referrers"}, {"channel", "Channels"},
		{"utm_source", "UTM source"}, {"utm_medium", "UTM medium"}, {"utm_campaign", "UTM campaign"}}},
	{"locations", "Locations", []tabDef{{"country", "Countries"}, {"region", "Regions"}, {"city", "Cities"},
		{"timezone", "Timezones"}}},
	{"tech", "Technology", []tabDef{{"browser", "Browsers"}, {"os", "Operating systems"},
		{"device", "Devices"}, {"screen", "Screens"}, {"lang", "Languages"}}},
	{"network", "Network", []tabDef{{"network", "Operators"}, {"http", "HTTP"}, {"tls", "TLS"},
		{"colo", "Data centres"}}},
	{"events", "Events", []tabDef{{"event", "Events"}}},
}

func cardOf(dim string) (cardDef, tabDef) {
	for _, c := range cardDefs {
		for _, t := range c.Tabs {
			if t.Dim == dim {
				return c, t
			}
		}
	}
	// host and tag can be filtered on but have no panel of their own.
	return cardDef{ID: dim, Title: dimLabel(dim)}, tabDef{dim, dimLabel(dim)}
}

var dimLabels = map[string]string{
	"path": "Page", "entry": "Entry page", "host": "Host", "referrer": "Referrer", "channel": "Channel", "event": "Event",
	"utm_source": "UTM source", "utm_medium": "UTM medium", "utm_campaign": "UTM campaign",
	"country": "Country", "region": "Region", "city": "City", "browser": "Browser",
	"os": "Operating system", "device": "Device", "screen": "Screen", "lang": "Language", "tag": "Tag",
	"timezone": "Timezone", "network": "Network", "http": "HTTP", "tls": "TLS", "colo": "Data centre",
}

func dimLabel(dim string) string { return dimLabels[dim] }

var valueLabels = map[string]map[string]string{
	"screen": {
		"xs": "Extra small (under 480 px)", "sm": "Small (480 to 767 px)", "md": "Medium (768 to 1023 px)",
		"lg": "Large (1024 to 1279 px)", "xl": "Extra large (1280 to 1535 px)", "2xl": "Widest (1536 px and up)",
	},
	"channel": {
		"direct": "Direct", "search": "Search", "social": "Social", "referral": "Other sites", "email": "Email",
		"paid": "Paid", "ai": "AI assistants", "campaign": "Campaign",
	},
	"device": {"desktop": "Desktop", "mobile": "Phone", "tablet": "Tablet", "tv": "TV"},
}

// countryName gives "United Kingdom" for "GB". Country codes are stored; a
// code without a name is shown as it is.
func countryName(code string) string {
	if name, ok := countryNames[strings.ToUpper(code)]; ok && len(code) == 2 {
		return name
	}
	return code
}

// valueLabel is a stored value as people read it: the name of a country, the
// words for a channel or a screen size, "Unknown" for none.
func valueLabel(dim, value string) string {
	if value == "" || value == store.None {
		return "Unknown"
	}
	if dim == "country" {
		return countryName(value)
	}
	if l, ok := valueLabels[dim][value]; ok {
		return l
	}
	return value
}

type tabView struct {
	Label  string
	URL    string
	Active bool
}

type panelRow struct {
	Label    string
	Visitors int64
	Count    int64
	Pct      float64 // width of the bar: percent of the row with the most visitors
	// URL is where choosing the row leads: the page filtered by it, or with
	// that filter taken off when it is the one in force.
	URL    string
	Chosen bool
	// For events: the fragment with the event's properties, and the whole
	// page with them open.
	PropsURL  string
	PropsPage string
	PropsOpen bool
}

// panelView is one breakdown: the tabs of its panel and the rows of the
// selected tab.
type panelView struct {
	CardID      string
	Title       string
	Tabs        []tabView
	Selected    string // label of the selected tab
	Header      string
	CountHeader string // empty hides the second number
	Events      bool   // rows carry a "Properties" link
	Rows        []panelRow
	MoreURL     string
	MoreLabel   string
	GeoCredit   *GeoCredit
}

func (s *Server) buildPanel(site *store.Site, v view, dim string, limit int) (panelView, error) {
	card, tab := cardOf(dim)
	// One more than is shown, to know whether there are more.
	rows, err := s.store.Breakdown(v.P.query(site.ID, v.Filters), dim, limit+1)
	if err != nil {
		return panelView{}, err
	}
	base := "/sites/" + itoa(site.ID)
	qs := v.query(change{})
	pv := panelView{CardID: card.ID, Title: card.Title, Selected: tab.Label, Header: dimLabel(dim), Events: dim == "event"}
	for _, t := range card.Tabs {
		pv.Tabs = append(pv.Tabs, tabView{t.Label, base + "/panel?dim=" + t.Dim + "&" + qs, t.Dim == dim})
	}
	switch dim {
	case "path":
		pv.CountHeader = "Views"
	case "entry":
		pv.CountHeader = "Visits"
	case "event":
		pv.CountHeader = "Events"
	}
	if len(rows) > limit {
		rows = rows[:limit]
		pv.MoreURL = base + "/panel?dim=" + dim + "&all=1&" + qs
		pv.MoreLabel = "Show all " + strings.ToLower(tab.Label)
	}
	// Choosing an entry page narrows the page to that path.
	filterDim := dim
	if dim == "entry" {
		filterDim = "path"
	}
	inForce := ""
	for _, f := range v.Filters {
		if f.Dim == filterDim {
			inForce = f.Value
		}
	}
	var top int64
	for _, r := range rows {
		if r.Visitors > top {
			top = r.Visitors
		}
	}
	// The timezone shares the panel but is not looked up in that data.
	if card.ID == "locations" && dim != "timezone" && len(rows) > 0 && s.geo.Text != "" {
		pv.GeoCredit = &s.geo
	}
	none := ""
	for _, r := range rows {
		value := r.Value
		if value == "" {
			value = store.None
		}
		row := panelRow{Label: valueLabel(dim, r.Value), Visitors: r.Visitors, Count: r.Count, Chosen: inForce == value}
		if top > 0 {
			row.Pct = float64(r.Visitors) / float64(top) * 100
		}
		if row.Chosen {
			row.URL = base + "?" + v.query(change{Dim: filterDim})
		} else {
			row.URL = base + "?" + v.query(change{Dim: filterDim, Value: value})
		}
		if dim == "event" {
			row.PropsURL = base + "/event?name=" + url.QueryEscape(r.Value) + "&" + v.query(change{Event: &none})
			row.PropsPage = base + "?" + v.query(change{Event: &r.Value}) + "#p-props"
			row.PropsOpen = v.Event == r.Value
		}
		pv.Rows = append(pv.Rows, row)
	}
	return pv, nil
}

// chip is one filter in force, named as the tables name things.
type chip struct {
	Label     string
	Name      string // the value alone, for naming the link that removes it
	RemoveURL string
}

func chips(site *store.Site, v view) []chip {
	var out []chip
	for _, f := range v.Filters {
		name := valueLabel(f.Dim, f.Value)
		out = append(out, chip{dimLabel(f.Dim) + ": " + name, name, "/sites/" + itoa(site.ID) + "?" + v.query(change{Dim: f.Dim})})
	}
	return out
}
