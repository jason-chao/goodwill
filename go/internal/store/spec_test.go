package store

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

// The dashboard queries are checked against cases shared with the other
// edition: spec/dashboard-events.json is the data and
// spec/dashboard-results.json is what each query must return for it.
//
// This edition is the reference. After changing the events or adding a case,
// run the test once with GOODWILL_WRITE_SPEC=1 to fill in the answers, and
// read the difference before keeping it.

const (
	specEvents  = "../../../spec/dashboard-events.json"
	specResults = "../../../spec/dashboard-results.json"
)

type specFilter struct {
	Dim   string `json:"dim"`
	Value string `json:"value"`
}

type specCase struct {
	Name         string          `json:"name"`
	Call         string          `json:"call"`
	Site         int64           `json:"site"`
	From         int64           `json:"from,omitempty"`
	To           int64           `json:"to,omitempty"`
	Filters      []specFilter    `json:"filters,omitempty"`
	Hourly       *bool           `json:"hourly,omitempty"`
	Dim          string          `json:"dim,omitempty"`
	Limit        int             `json:"limit,omitempty"`
	Event        string          `json:"event,omitempty"`
	ValuesPerKey int             `json:"valuesPerKey,omitempty"`
	Now          int64           `json:"now,omitempty"`
	Since        *int64          `json:"since,omitempty"`
	Want         json.RawMessage `json:"want,omitempty"`
}

// specColumns are the keys an event in the file may have, other than site.
var specColumns = map[string]bool{
	"ts": true, "local_day": true, "local_hour": true, "kind": true, "name": true, "visitor": true, "visit": true,
	"host": true, "path": true, "title": true, "ref_host": true, "ref_path": true, "channel": true,
	"utm_source": true, "utm_medium": true, "utm_campaign": true, "utm_content": true, "utm_term": true,
	"browser": true, "os": true, "device": true, "screen": true, "lang": true, "country": true, "region": true,
	"city": true, "tag": true, "distinct_id": true, "lcp": true, "inp": true, "cls": true, "fcp": true,
	"ttfb": true, "props": true,
}

func specStore(t *testing.T) *Store {
	t.Helper()
	raw, err := os.ReadFile(specEvents)
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Events []map[string]any
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&file); err != nil {
		t.Fatal(err)
	}
	if len(file.Events) == 0 {
		t.Fatal("no events")
	}
	st, err := Open(filepath.Join(t.TempDir(), "spec.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	tx, err := st.w.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i, e := range file.Events {
		cols, marks, args := []string{}, []string{}, []any{}
		for k, v := range e {
			col := k
			switch {
			case k == "site":
				col = "site_id"
			case !specColumns[k]:
				t.Fatalf("event %d: unknown key %q", i, k)
			}
			switch x := v.(type) {
			case json.Number:
				if n, err := x.Int64(); err == nil {
					v = n
				} else if f, err := x.Float64(); err == nil {
					v = f
				} else {
					t.Fatalf("event %d: %s: %v", i, k, err)
				}
			case string:
				if k == "visitor" || k == "visit" {
					v = []byte(x)
				}
			default:
				t.Fatalf("event %d: %s has a value of type %T", i, k, v)
			}
			cols, marks, args = append(cols, col), append(marks, "?"), append(args, v)
		}
		_, err := tx.Exec("insert into events ("+strings.Join(cols, ", ")+") values ("+strings.Join(marks, ", ")+")", args...)
		if err != nil {
			t.Fatalf("event %d: %v", i, err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	return st
}

// run answers one case in the shape the results file uses.
func (c specCase) run(st *Store) (any, error) {
	q := Query{SiteID: c.Site, From: c.From, To: c.To}
	for _, f := range c.Filters {
		q.Filters = append(q.Filters, Filter{f.Dim, f.Value})
	}
	type obj = map[string]any
	switch c.Call {
	case "stats":
		s, err := st.Stats(q)
		return obj{"views": s.Views, "visitors": s.Visitors, "visits": s.Visits, "bounces": s.Bounces, "duration": s.Duration}, err
	case "series":
		points, err := st.Series(q, c.Hourly != nil && *c.Hourly)
		out := []obj{}
		for _, p := range points {
			out = append(out, obj{"day": p.Day, "hour": p.Hour, "views": p.Views, "visitors": p.Visitors})
		}
		return out, err
	case "breakdown":
		rows, err := st.Breakdown(q, c.Dim, c.Limit)
		out := []obj{}
		for _, r := range rows {
			out = append(out, obj{"value": r.Value, "visitors": r.Visitors, "count": r.Count})
		}
		return out, err
	case "eventProps":
		props, err := st.EventProps(q, c.Event, c.ValuesPerKey)
		out := []obj{}
		for _, p := range props {
			values := []obj{}
			for _, v := range p.Values {
				values = append(values, obj{"value": v.Value, "count": v.Count, "visitors": v.Visitors})
			}
			out = append(out, obj{"key": p.Key, "count": p.Count, "numeric": p.Numeric, "sum": p.Sum, "avg": p.Avg,
				"min": p.Min, "max": p.Max, "values": values})
		}
		return out, err
	case "realtime":
		rt, err := st.Realtime(c.Site, c.Now)
		if err != nil {
			return nil, err
		}
		minutes, recent := obj{}, []obj{}
		for m, n := range rt.Minutes {
			minutes[strconv.FormatInt(m, 10)] = n
		}
		for _, r := range rt.Recent {
			recent = append(recent, obj{"ts": r.TS, "kind": r.Kind, "name": r.Name, "path": r.Path, "country": r.Country,
				"browser": r.Browser, "refHost": r.RefHost})
		}
		return obj{"active": rt.Active, "minutes": minutes, "recent": recent}, nil
	case "dailyViews":
		var since int64
		if c.Since != nil {
			since = *c.Since
		}
		daily, err := st.DailyViews(c.Site, since)
		out := obj{}
		for day, n := range daily {
			out[strconv.Itoa(day)] = n
		}
		return out, err
	}
	return nil, os.ErrInvalid
}

func TestDashboardSpec(t *testing.T) {
	st := specStore(t)
	raw, err := os.ReadFile(specResults)
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Cases []specCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	write := os.Getenv("GOODWILL_WRITE_SPEC") != ""
	for i, c := range file.Cases {
		got, err := c.run(st)
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		gotJSON, err := json.Marshal(got)
		if err != nil {
			t.Fatal(err)
		}
		if write {
			file.Cases[i].Want = gotJSON
			continue
		}
		var g, w any
		json.Unmarshal(gotJSON, &g)
		if err := json.Unmarshal(c.Want, &w); err != nil {
			t.Errorf("%s: no usable answer in the file: %v", c.Name, err)
			continue
		}
		if !reflect.DeepEqual(g, w) {
			t.Errorf("%s:\n got %s\nwant %s", c.Name, gotJSON, c.Want)
		}
	}
	if !write {
		return
	}
	// One case per line, so a change to the answers reads well as a difference.
	var b bytes.Buffer
	b.WriteString("{\n  \"cases\": [\n")
	for i, c := range file.Cases {
		// The answers hold text sent by visitors' browsers; keep it readable rather than escaped.
		var line bytes.Buffer
		enc := json.NewEncoder(&line)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(c); err != nil {
			t.Fatal(err)
		}
		b.WriteString("    ")
		b.Write(bytes.TrimSpace(line.Bytes()))
		if i < len(file.Cases)-1 {
			b.WriteByte(',')
		}
		b.WriteByte('\n')
	}
	b.WriteString("  ]\n}\n")
	if err := os.WriteFile(specResults, b.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("wrote the answers to %d cases", len(file.Cases))
}
