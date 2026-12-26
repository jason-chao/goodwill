package enrich

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

// The shape of spec/enrich.json, which holds the cases every edition has to
// agree on. A note says why a case is there, where that is not plain.
type enrichSpec struct {
	About      string `json:"about"`
	ParseAgent []struct {
		Note string    `json:"note,omitempty"`
		UA   string    `json:"ua"`
		Want agentWant `json:"want"`
	} `json:"parseAgent"`
	ScreenBucket []stringCase `json:"screenBucket"`
	Language     []stringCase `json:"language"`
	Truncate     []struct {
		Note string `json:"note,omitempty"`
		In   string `json:"in"`
		N    int    `json:"n"`
		Want string `json:"want"`
	} `json:"truncate"`
	Host      []stringCase `json:"host"`
	ParsePage []struct {
		Note      string   `json:"note,omitempty"`
		URL       string   `json:"url"`
		Hostname  string   `json:"hostname"`
		KeepQuery []string `json:"keepQuery"`
		Want      pageWant `json:"want"`
	} `json:"parsePage"`
	ParseReferrer []struct {
		Note     string       `json:"note,omitempty"`
		Raw      string       `json:"raw"`
		PageHost string       `json:"pageHost"`
		Want     referrerWant `json:"want"`
	} `json:"parseReferrer"`
	Channel []struct {
		Note      string `json:"note,omitempty"`
		RefHost   string `json:"refHost"`
		UTMSource string `json:"utmSource"`
		UTMMedium string `json:"utmMedium"`
		Want      string `json:"want"`
	} `json:"channel"`
	Props []struct {
		Note string         `json:"note,omitempty"`
		Data map[string]any `json:"data"`
		Want map[string]any `json:"want"`
	} `json:"props"`
}

type stringCase struct {
	Note string `json:"note,omitempty"`
	In   string `json:"in"`
	Want string `json:"want"`
}

type agentWant struct {
	Browser string `json:"browser"`
	OS      string `json:"os"`
	Device  string `json:"device"`
}

type pageWant struct {
	Host        string `json:"host"`
	Path        string `json:"path"`
	UTMSource   string `json:"utmSource"`
	UTMMedium   string `json:"utmMedium"`
	UTMCampaign string `json:"utmCampaign"`
	UTMContent  string `json:"utmContent"`
	UTMTerm     string `json:"utmTerm"`
}

type referrerWant struct {
	Host string `json:"host"`
	Path string `json:"path"`
}

// text is s as it reads once written out as JSON: each byte that is not part
// of a well-formed character becomes U+FFFD. A URL can decode to such bytes
// ("%FF"), and the shared cases can only hold text.
func text(s string) string {
	return string([]rune(s))
}

func readEnrichSpec(t *testing.T) enrichSpec {
	t.Helper()
	raw, err := os.ReadFile("../../../spec/enrich.json")
	if err != nil {
		t.Fatal(err)
	}
	var spec enrichSpec
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	return spec
}

func TestEnrichSpec(t *testing.T) {
	spec := readEnrichSpec(t)

	// A section that went missing, or was renamed in the file, must not
	// pass for want of cases.
	for name, n := range map[string]int{
		"parseAgent": len(spec.ParseAgent), "screenBucket": len(spec.ScreenBucket), "language": len(spec.Language),
		"truncate": len(spec.Truncate), "host": len(spec.Host), "parsePage": len(spec.ParsePage),
		"parseReferrer": len(spec.ParseReferrer), "channel": len(spec.Channel), "props": len(spec.Props),
	} {
		if n == 0 {
			t.Errorf("%s: no cases", name)
		}
	}

	for _, c := range spec.ParseAgent {
		a := ParseAgent(c.UA)
		if got := (agentWant{a.Browser, a.OS, a.Device}); got != c.Want {
			t.Errorf("ParseAgent(%q) = %+v, want %+v", c.UA, got, c.Want)
		}
	}
	for _, c := range spec.ScreenBucket {
		if got := ScreenBucket(c.In); got != c.Want {
			t.Errorf("ScreenBucket(%q) = %q, want %q", c.In, got, c.Want)
		}
	}
	for _, c := range spec.Language {
		if got := Language(c.In); got != c.Want {
			t.Errorf("Language(%q) = %q, want %q", c.In, got, c.Want)
		}
	}
	for _, c := range spec.Truncate {
		if got := Truncate(c.In, c.N); got != c.Want {
			t.Errorf("Truncate(%q, %d) = %q, want %q", c.In, c.N, got, c.Want)
		}
	}
	for _, c := range spec.Host {
		if got := text(Host(c.In)); got != c.Want {
			t.Errorf("Host(%q) = %q, want %q", c.In, got, c.Want)
		}
	}
	for _, c := range spec.ParsePage {
		p := ParsePage(c.URL, c.Hostname, c.KeepQuery)
		got := pageWant{text(p.Host), text(p.Path), text(p.UTMSource), text(p.UTMMedium), text(p.UTMCampaign),
			text(p.UTMContent), text(p.UTMTerm)}
		if got != c.Want {
			t.Errorf("ParsePage(%q, %q, %q) = %+v, want %+v", c.URL, c.Hostname, c.KeepQuery, got, c.Want)
		}
	}
	for _, c := range spec.ParseReferrer {
		r := ParseReferrer(c.Raw, c.PageHost)
		if got := (referrerWant{text(r.Host), text(r.Path)}); got != c.Want {
			t.Errorf("ParseReferrer(%q, %q) = %+v, want %+v", c.Raw, c.PageHost, got, c.Want)
		}
	}
	for _, c := range spec.Channel {
		if got := Channel(c.RefHost, c.UTMSource, c.UTMMedium); got != c.Want {
			t.Errorf("Channel(%q, %q, %q) = %q, want %q", c.RefHost, c.UTMSource, c.UTMMedium, got, c.Want)
		}
	}
	for _, c := range spec.Props {
		got := Props(c.Data)
		if len(got) == 0 && len(c.Want) == 0 {
			continue
		}
		if !reflect.DeepEqual(got, c.Want) {
			t.Errorf("%s: Props(%v) = %v, want %v", c.Note, c.Data, got, c.Want)
		}
	}
}
