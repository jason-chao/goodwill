package store

import (
	"encoding/json"
	"os"
	"testing"
)

// The kind numbers are shared with the other edition through spec/kinds.json.
func TestKindsMatchSpec(t *testing.T) {
	raw, err := os.ReadFile("../../../spec/kinds.json")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct{ Kinds map[string]int }
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	want := map[string]int{"pageview": KindPageview, "custom": KindCustom, "performance": KindPerformance, "identify": KindIdentify}
	if len(spec.Kinds) != len(want) {
		t.Fatalf("spec lists %d kinds, the program has %d", len(spec.Kinds), len(want))
	}
	for name, n := range want {
		if spec.Kinds[name] != n {
			t.Errorf("%s is %d here and %d in the spec", name, n, spec.Kinds[name])
		}
	}
}
