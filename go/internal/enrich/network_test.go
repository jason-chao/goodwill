package enrich

import (
	"encoding/json"
	"os"
	"testing"
)

// The cases in spec/network.json are the ones every edition has to agree on.
func TestNetworkSpec(t *testing.T) {
	raw, err := os.ReadFile("../../../spec/network.json")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Cases []struct {
			Name     string         `json:"name"`
			Supplied map[string]any `json:"supplied"`
			Want     struct {
				TZ      string `json:"tz"`
				ASN     int64  `json:"asn"`
				Network string `json:"network"`
				HTTP    string `json:"http"`
				TLS     string `json:"tls"`
				Colo    string `json:"colo"`
			} `json:"want"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	if len(spec.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range spec.Cases {
		s := c.Supplied
		got := SuppliedNetwork(s["timezone"], s["asn"], s["network"], s["protocol"], s["tls"], s["colo"])
		if want := Network(c.Want); got != want {
			t.Errorf("%s: got %+v, want %+v", c.Name, got, want)
		}
	}
}
