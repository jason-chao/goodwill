package enrich

import (
	"encoding/json"
	"os"
	"testing"
)

func TestSuppliedLocationSpec(t *testing.T) {
	raw, err := os.ReadFile("../../../spec/location.json")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Cases []struct {
			Name     string
			Supplied struct{ Country, Region, City string }
			Want     *struct{ Country, Region, City string }
		}
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	if len(spec.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range spec.Cases {
		got, ok := SuppliedLocation(c.Supplied.Country, c.Supplied.Region, c.Supplied.City)
		switch {
		case c.Want == nil && ok:
			t.Errorf("%s: got %+v, want it refused", c.Name, got)
		case c.Want != nil && (!ok || got != Location(*c.Want)):
			t.Errorf("%s: got %+v (usable %v), want %+v", c.Name, got, ok, *c.Want)
		}
	}
}
