package dashboard

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/jason-chao/goodwill/go/internal/auth"
	"github.com/jason-chao/goodwill/go/internal/store"
)

var now = time.Date(2026, 6, 15, 13, 30, 0, 0, time.UTC)

type client struct {
	t      *testing.T
	h      http.Handler
	cookie *http.Cookie
}

func (c *client) do(method, path string, form url.Values, hdr map[string]string) *httptest.ResponseRecorder {
	c.t.Helper()
	var r *http.Request
	if form != nil {
		r = httptest.NewRequest(method, path, strings.NewReader(form.Encode()))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		r.Header.Set("Origin", "http://example.com")
	} else {
		r = httptest.NewRequest(method, path, nil)
	}
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	if c.cookie != nil {
		r.AddCookie(c.cookie)
	}
	w := httptest.NewRecorder()
	c.h.ServeHTTP(w, r)
	for _, ck := range w.Result().Cookies() {
		if ck.Name == "goodwill_session" {
			c.cookie = ck
		}
	}
	return w
}

func setup(t *testing.T) (*client, *store.Store, *store.Site) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "d.db"))
	if err != nil {
		t.Fatal(err)
	}
	st.StartWriter()
	t.Cleanup(func() { st.Close() })
	site := &store.Site{Name: "Demo <site>", Timezone: "Europe/London", SaltInterval: "day",
		Domains: []string{"example.com"}, Settings: store.DefaultSettings()}
	if err := st.CreateSite(site); err != nil {
		t.Fatal(err)
	}
	hash, _ := auth.HashPassword("correct-horse-battery")
	st.UpsertUser("admin", hash)

	ts := now.Add(-10 * time.Minute).Unix()
	ev := func(kind int, visitor, visit, path string, mut func(*store.Event)) {
		e := &store.Event{SiteID: site.ID, TS: ts, LocalDay: 20260615, LocalHour: 14, Kind: kind,
			Visitor: []byte(visitor + "0000000")[:8], Visit: []byte(visit + "0000000")[:8], Path: path,
			Country: "GB", Browser: "Chrome", OS: "Windows", Device: "desktop", Screen: "xl", Lang: "en-GB"}
		if mut != nil {
			mut(e)
		}
		st.Enqueue(e)
		ts += 30
	}
	ev(store.KindPageview, "A", "1", "/", func(e *store.Event) { e.RefHost, e.Channel = "google.com", "search" })
	ev(store.KindPageview, "A", "1", "/pricing", nil)
	ev(store.KindCustom, "A", "1", "/pricing", func(e *store.Event) {
		e.Name = "signup"
		e.Props = map[string]any{"plan": "<b>pro</b>", "seats": 3.0}
	})
	ev(store.KindPageview, "B", "2", "/<script>alert(1)</script>", func(e *store.Event) { e.Channel, e.Country = "direct", "" })
	st.Flush()

	srv, err := New(st, &auth.Sessions{Store: st}, "test", GeoCredit{Text: "Geo credit", URL: "https://geo.example"}, "https://stats.example.com")
	if err != nil {
		t.Fatal(err)
	}
	srv.Now = func() time.Time { return now }
	return &client{t: t, h: srv.Routes()}, st, site
}

func (c *client) login() {
	c.t.Helper()
	w := c.do("POST", "/login", url.Values{"username": {"admin"}, "password": {"correct-horse-battery"}}, nil)
	if w.Code != http.StatusSeeOther || c.cookie == nil {
		c.t.Fatalf("login: status %d, cookie %v", w.Code, c.cookie)
	}
}

func TestSignInIsRequired(t *testing.T) {
	c, _, _ := setup(t)
	for _, path := range []string{"/", "/sites/1", "/sites/1/panel?dim=path", "/sites/1/event?name=signup",
		"/sites/1/realtime", "/sites/1/realtime/data", "/sites/1/setup"} {
		w := c.do("GET", path, nil, nil)
		if w.Code != http.StatusSeeOther || w.Header().Get("Location") != "/login" {
			t.Errorf("%s without a session: status %d, location %q", path, w.Code, w.Header().Get("Location"))
		}
		if strings.Contains(w.Body.String(), "Demo") {
			t.Errorf("%s leaked content without a session", path)
		}
	}
	w := c.do("GET", "/sites/1/realtime/data", nil, map[string]string{"HX-Request": "true"})
	if w.Code != http.StatusUnauthorized || w.Header().Get("HX-Redirect") != "/login" {
		t.Errorf("partial without a session: status %d", w.Code)
	}
	if w := c.do("GET", "/static/app.css", nil, nil); w.Code != http.StatusOK {
		t.Errorf("static file: status %d", w.Code)
	}
}

func TestLogin(t *testing.T) {
	c, _, _ := setup(t)
	if w := c.do("GET", "/login", nil, nil); w.Code != 200 || !strings.Contains(w.Body.String(), `name="password"`) {
		t.Fatalf("login form: status %d", w.Code)
	}
	w := c.do("POST", "/login", url.Values{"username": {"admin"}, "password": {"wrong"}}, nil)
	if w.Code != http.StatusUnauthorized || c.cookie != nil || !strings.Contains(w.Body.String(), "Wrong username or password.") {
		t.Errorf("wrong password: status %d", w.Code)
	}
	w = c.do("POST", "/login", url.Values{"username": {"nobody"}, "password": {"correct-horse-battery"}}, nil)
	if w.Code != http.StatusUnauthorized || c.cookie != nil {
		t.Errorf("unknown user: status %d", w.Code)
	}
	// A form posted from another site is refused before the password is looked at.
	w = c.do("POST", "/login", url.Values{"username": {"admin"}, "password": {"correct-horse-battery"}},
		map[string]string{"Origin": "https://evil.example"})
	if w.Code != http.StatusForbidden || c.cookie != nil {
		t.Errorf("cross-site login: status %d", w.Code)
	}

	c.login()
	if !c.cookie.HttpOnly || c.cookie.SameSite != http.SameSiteLaxMode {
		t.Errorf("session cookie flags: %+v", c.cookie)
	}
	if w := c.do("GET", "/", nil, nil); w.Code != 200 {
		t.Fatalf("after login: status %d", w.Code)
	}

	// Signing out needs the session's token.
	if w := c.do("POST", "/logout", url.Values{"csrf": {"guess"}}, nil); w.Code != http.StatusForbidden {
		t.Errorf("logout with a wrong token: status %d", w.Code)
	}
	body := c.do("GET", "/", nil, nil).Body.String()
	m := regexp.MustCompile(`name="csrf" value="([^"]+)"`).FindStringSubmatch(body)
	if m == nil {
		t.Fatal("no CSRF token in the page")
	}
	old := c.cookie
	if w := c.do("POST", "/logout", url.Values{"csrf": {m[1]}}, nil); w.Code != http.StatusSeeOther {
		t.Errorf("logout: status %d", w.Code)
	}
	c.cookie = old
	if w := c.do("GET", "/", nil, nil); w.Code != http.StatusSeeOther {
		t.Errorf("old cookie still works after logout: status %d", w.Code)
	}
}

func TestLoginThrottle(t *testing.T) {
	c, _, _ := setup(t)
	var last int
	for i := 0; i < 12; i++ {
		last = c.do("POST", "/login", url.Values{"username": {"admin"}, "password": {"wrong"}}, nil).Code
	}
	if last != http.StatusUnauthorized {
		t.Fatalf("status %d", last)
	}
	w := c.do("POST", "/login", url.Values{"username": {"admin"}, "password": {"correct-horse-battery"}}, nil)
	if c.cookie != nil || !strings.Contains(w.Body.String(), "Too many failed sign-in attempts") {
		t.Error("sign-in was not paused after repeated failures")
	}
}

func TestPages(t *testing.T) {
	c, _, _ := setup(t)
	c.login()

	body := func(path string) string {
		t.Helper()
		w := c.do("GET", path, nil, nil)
		if w.Code != 200 {
			t.Fatalf("%s: status %d: %s", path, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	part := func(path string) string {
		t.Helper()
		w := c.do("GET", path, nil, map[string]string{"HX-Request": "true"})
		if w.Code != 200 {
			t.Fatalf("%s: status %d: %s", path, w.Code, w.Body.String())
		}
		if strings.Contains(w.Body.String(), "<html") {
			t.Errorf("%s: a part of a page was sent as a whole page", path)
		}
		return w.Body.String()
	}
	has := func(path, page string, wants ...string) {
		t.Helper()
		for _, s := range wants {
			if !strings.Contains(page, s) {
				t.Errorf("%s: missing %q", path, s)
			}
		}
	}

	page := body("/")
	has("/", page, "Demo &lt;site&gt;", "Visitors today", `class="sitelist"`, `<b class="hatch"`, "in 14 days",
		`<span class="who">admin</span>`, `<span class="me">Signed in as admin</span>`,
		`/static/app.css?v=test`, `/static/app.js?v=test`)
	// The location credit belongs beside location data, not on every page.
	if strings.Contains(page, "Geo credit") {
		t.Error("the sites list shows no location data but carries the credit")
	}
	for _, gone := range []string{"uplot", "Settings", ">Theme<"} {
		if strings.Contains(page, gone) {
			t.Errorf("the sites list should not mention %q", gone)
		}
	}

	page = body("/sites/1?period=today")
	has("site", page, "Demo &lt;site&gt;", "Bounce rate", "/pricing", "google.com", "United Kingdom", "signup", "Unknown",
		"Show as a table", `href="/sites/1?f=path%3A%2Fpricing&amp;period=today"`,
		// The chart is drawn by the server, with its figures as a table beside it.
		`<h2 id="chart-title">Visitors per hour</h2>`, `<rect class="slot"`, `data-label="14:00 to 14:30 (this hour, so far)"`,
		`data-now="2 visitors · 3 page views"`, "Yesterday, up to 14:30", "15:00 onwards: still to come",
		`<td>13:00 to 14:00</td><td class="r num">0</td>`, `<td class="r num">still to come</td>`,
		// The row of sites and the parts of this one.
		`<nav class="pivot sites" aria-label="Sites">`, `<a href="/sites/1?period=today" aria-current="true">Demo &lt;site&gt;</a>`,
		`<a href="/sites/1" aria-current="page">Overview</a>`, `<a href="/sites/1/setup">Setup</a>`,
		`<span class="range num">Mon 15 Jun 2026, up to 14:30</span>`,
		"Changes are for so far today against yesterday up to 14:30.",
		// The most common event's properties are fetched once the page is up.
		`id="p-props" aria-label="Event properties" hx-get="/sites/1/event?name=signup&amp;period=today" hx-trigger="load"`)
	// Values that came from visitors are escaped wherever they appear.
	if strings.Contains(page, "<script>alert(1)</script>") {
		t.Error("a page path was rendered without escaping")
	}
	has("site", page, "/&lt;script&gt;alert(1)&lt;/script&gt;")
	// Two visitors, two visits, three page views; one visit is a single page.
	for _, want := range []string{
		`href="/sites/1?period=today" aria-current="true"><span class="t">Visitors<span class="sr">, charted below</span></span><span class="v num">2</span>`,
		`href="/sites/1?measure=views&amp;period=today"><span class="t">Page views<span class="sr"></span></span><span class="v num">3</span>`,
		`<span class="v num">50%</span>`, "no earlier figures",
		`<span class="t">Right now</span>`, `<span class="c">visitors, last 5 minutes</span>`,
	} {
		has("site tiles", page, want)
	}

	// One credit, as a link, in the Locations panel only.
	if n := strings.Count(page, "Geo credit"); n != 1 {
		t.Errorf("site page shows the location credit %d times, want 1", n)
	}
	has("credit", page, `<a href="https://geo.example" rel="noopener" target="_blank">Geo credit</a>`)
	if i, j := strings.Index(page, `id="p-locations"`), strings.Index(page, "Geo credit"); i < 0 || j < i ||
		j > strings.Index(page, `id="p-tech"`) {
		t.Error("the location credit is not inside the Locations panel")
	}
	has("locations panel", part("/sites/1/panel?dim=city&period=today"), "Nothing recorded")
	if strings.Contains(part("/sites/1/panel?dim=city&period=today"), "Geo credit") {
		t.Error("an empty location breakdown carries the credit")
	}
	if !strings.Contains(part("/sites/1/panel?dim=country&period=today"), "Geo credit") {
		t.Error("the country breakdown loaded on its own lacks the credit")
	}
	if strings.Contains(part("/sites/1/panel?dim=browser&period=today"), "Geo credit") {
		t.Error("a non-location breakdown carries the credit")
	}

	page = body("/sites/1?period=30d")
	has("30 days", page, "Visitors are recognised for one day at a time", "Visitors per day", "30 days before", "Today so far",
		`<span class="range num">17 May to 15 Jun 2026</span>`)
	if strings.Contains(body("/sites/1?period=today"), "Visitors are recognised") {
		t.Error("the salt note should not appear when the period fits inside one interval")
	}
	has("12 months", body("/sites/1?period=12m"), "Visitors per month", `data-label="Jun 2026 (this month, so far)"`,
		`<span class="range num">16 Jun 2025 to 15 Jun 2026</span>`)

	// Another headline number can be charted: the tile says so and the links keep it.
	page = body("/sites/1?period=today&measure=bounce")
	has("measure", page, `<h2 id="chart-title">Bounce rate per hour</h2>`, `data-now="50% bounce rate · 2 visitors · 3 page views"`,
		`aria-current="true"><span class="t">Bounce rate<span class="sr">, charted below</span>`,
		`href="/sites/1?f=path%3A%2Fpricing&amp;measure=bounce&amp;period=today"`, `<a href="/sites/1?measure=bounce&amp;period=7d">Last 7 days</a>`)
	has("an unknown measure is the default", body("/sites/1?period=today&measure=nonsense"), "Visitors per hour")

	page = body("/sites/1?period=today&f=referrer:google.com&f=bogus:1")
	has("filtered", page, `<span class="chip"><span>Referrer: google.com</span><a href="/sites/1?period=today" aria-label="Remove google.com filter">×</a></span>`,
		`<span class="v num">1</span>`, `<a class="linkbtn" href="/sites/1?period=today">Clear all</a>`,
		// The row in force takes the filter off again.
		`<a class="row" href="/sites/1?period=today" aria-current="true"><span class="lab">google.com<small>remove filter</small>`)
	if strings.Contains(page, "bogus") {
		t.Error("an unknown filter dimension was accepted")
	}
	has("a country filter is named in words", body("/sites/1?period=today&f=country:GB"), "Country: United Kingdom")

	page = body("/sites/1?period=custom&from=2026-06-01&to=2026-06-15")
	has("custom", page, "1 to 15 Jun 2026", `value="2026-06-01"`, `<form class="custom" method="get" action="/sites/1">`,
		`<a href="/sites/1?from=2026-06-01&amp;period=custom&amp;to=2026-06-15" aria-current="true">Custom range</a>`)
	page = body("/sites/1?period=custom&from=2026-06-15&to=2026-06-01")
	has("bad custom range falls back", page, `aria-current="true">Last 7 days</a>`)
	if strings.Contains(page, `<form class="custom"`) {
		t.Error("the date fields are shown without a custom range")
	}

	page = part("/sites/1/panel?dim=channel&period=today")
	has("panel", page, "Search", "Direct", `role="tab" aria-selected="true" tabindex="0" hx-get="/sites/1/panel?dim=channel&amp;period=today" hx-target="#p-sources"`,
		`<div role="tabpanel" aria-label="Channels">`, `<span>Channel</span><span>Visitors</span>`)
	has("entry panel", part("/sites/1/panel?dim=entry&period=today"), "Entry page", "Visits")
	// Opened in a browser rather than fetched into the overview, a panel is a page of its own.
	page = body("/sites/1/panel?dim=channel&period=today")
	has("panel alone", page, "<html", `<section class="panel solo" id="p-sources" aria-label="Sources">`,
		`<a href="/sites/1?period=today">Back to the overview</a>`)

	page = part("/sites/1/event?name=signup&period=today")
	has("props", page, "Sent with “signup”.", "seats", `<span class="sub">a number, in 1 event</span>`,
		`<b class="num">3</b><span>Total</span>`, "&lt;b&gt;pro&lt;/b&gt;", `class="propgrid"`)
	if strings.Contains(page, "<b>pro</b>") {
		t.Error("a property value was rendered without escaping")
	}
	// Without script, "Properties" leads to the overview with that event's properties open.
	page = body("/sites/1?period=today")
	has("properties link", page, `<a class="props" href="/sites/1?event=signup&amp;period=today#p-props" hx-get="/sites/1/event?name=signup&amp;period=today" hx-target="#p-props" hx-swap="innerHTML" aria-current="true">Properties<span class="sr"> of signup</span></a>`)
	page = body("/sites/1?period=today&event=signup")
	has("properties open", page, "Sent with “signup”.", `id="p-props" aria-label="Event properties"><h2>`)
	has("event page", body("/sites/1/event?name=signup&period=today"), "<html", `<section class="panel solo" id="p-props"`,
		`<a href="/sites/1?event=signup&amp;period=today">Back to the overview</a>`)

	page = body("/sites/1/realtime")
	has("realtime", page, `<span class="t">Visitors</span><span class="v num">0</span><span class="c">in the last 5 minutes</span>`,
		"Latest activity", "Event: signup", `id="rt-poll" hx-get="/sites/1/realtime/data" hx-trigger="every 5s" hx-swap="none"`, "Geo credit",
		`<span>Came from</span><span>Network</span>`, `<span class="d">United Kingdom</span>`, `<span class="d">Direct</span>`,
		`<a href="/sites/1/realtime" aria-current="page">Realtime</a>`, `id="rt-pause" aria-pressed="false" data-script hidden`)
	if strings.Contains(page, "hx-swap-oob") {
		t.Error("the realtime page marks its own parts as replacements")
	}
	page = part("/sites/1/realtime/data")
	has("realtime data", page, `id="rt-tiles" hx-swap-oob="true"`, `id="rt-chart" hx-swap-oob="true"`, `id="rt-table"`,
		`id="rt-act" hx-swap-oob="true"`, `id="rt-clock" hx-swap-oob="true">14:30:00</span>`)

	anon := &client{t: t, h: c.h}
	if w := anon.do("GET", "/login", nil, nil); w.Code != 200 || strings.Contains(w.Body.String(), "Geo credit") {
		t.Errorf("sign-in page: status %d, or it carries the credit", w.Code)
	}
	page = body("/sites/1/setup")
	if strings.Contains(page, "Geo credit") {
		t.Error("the setup page carries the credit")
	}
	has("setup", page, "https://stats.example.com/script.js", "data-website-id=", "One day at a time", "example.com",
		`<a href="/sites/1/setup" aria-current="page">Setup</a>`, "goodwill site set 1", `data-copy="snippet" hidden`)

	w := c.do("GET", "/sites/1/panel?dim=visitor", nil, nil)
	if w.Code != http.StatusBadRequest {
		t.Errorf("unknown dimension: status %d", w.Code)
	}

	w = c.do("GET", "/sites/1", nil, nil)
	if csp := w.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'self'") {
		t.Errorf("CSP = %q", csp)
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Error("dashboard pages should not be cached")
	}
}

func TestNotFound(t *testing.T) {
	c, _, _ := setup(t)
	// Without a session, nothing says what is and is not there.
	if w := c.do("GET", "/nope", nil, nil); w.Code != http.StatusSeeOther || w.Header().Get("Location") != "/login" {
		t.Errorf("/nope without a session: status %d", w.Code)
	}
	c.login()
	for _, path := range []string{"/sites/999", "/sites/abc", "/nope", "/sites/1/nope", "/sites/999/setup"} {
		w := c.do("GET", path, nil, nil)
		page := w.Body.String()
		if w.Code != http.StatusNotFound {
			t.Errorf("%s: status %d, want 404", path, w.Code)
		}
		for _, want := range []string{"<html", "There is nothing at this address", `<a class="btn" href="/">Go to sites</a>`,
			`<span class="who">admin</span>`, `action="/theme"`} {
			if !strings.Contains(page, want) {
				t.Errorf("%s: the page lacks %q", path, want)
			}
		}
		if w.Header().Get("Content-Security-Policy") == "" || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: the page lacks the dashboard's headers", path)
		}
	}
	// A part of a page gets a line of text, which is left unshown.
	w := c.do("GET", "/sites/999/panel?dim=path", nil, map[string]string{"HX-Request": "true"})
	if w.Code != http.StatusNotFound || strings.Contains(w.Body.String(), "<html") {
		t.Errorf("a missing part: status %d, body %q", w.Code, w.Body.String())
	}
	if w := c.do("GET", "/static/nope.css", nil, nil); w.Code != http.StatusNotFound {
		t.Errorf("a missing static file: status %d", w.Code)
	}
}

func TestWaitingForTheFirstVisit(t *testing.T) {
	c, st, _ := setup(t)
	c.login()
	empty := &store.Site{Name: "Quiet", Timezone: "UTC", SaltInterval: "day", Settings: store.DefaultSettings()}
	if err := st.CreateSite(empty); err != nil {
		t.Fatal(err)
	}
	page := c.do("GET", "/sites/2", nil, nil).Body.String()
	for _, want := range []string{"Waiting for the first visit", "Add the tracking code to every page of the site; the first visit",
		`<pre class="code mono" id="snippet">&lt;script defer src=&#34;https://stats.example.com/script.js&#34; data-website-id=&#34;` + empty.PublicID,
		`<a href="/sites/2/setup">Open setup</a>`, `<a href="/sites/1?period=7d">Demo &lt;site&gt;</a>`, "Any domain"} {
		if !strings.Contains(page, want) {
			t.Errorf("an empty site: missing %q", want)
		}
	}
	if strings.Contains(page, `class="tiles"`) {
		t.Error("an empty site shows headline numbers")
	}
	// A site that has had visitors, in a period without any, is shown as usual.
	page = c.do("GET", "/sites/1?period=yesterday", nil, nil).Body.String()
	if strings.Contains(page, "Waiting for the first visit") || !strings.Contains(page, `class="tiles"`) {
		t.Error("a quiet period of a site with visitors is shown as waiting")
	}
}

// What the page shows to someone who is not given a site's Setup, or who
// does not add sites.
func TestWithoutSetup(t *testing.T) {
	_, st, site := setup(t)
	srv, err := New(st, &auth.Sessions{Store: st}, "test", GeoCredit{}, "")
	if err != nil {
		t.Fatal(err)
	}
	render := func(name string, data map[string]any) string {
		t.Helper()
		w := httptest.NewRecorder()
		srv.render(w, 200, name, data)
		if w.Code != 200 {
			t.Fatalf("%s: %s", name, w.Body.String())
		}
		return w.Body.String()
	}
	n := nav(site, "overview", false)
	n["Sites"] = []siteLink{{site.Name, "/sites/1", true}}
	page := render("site.html", map[string]any{"Base": srv.base(nil, "x"), "Site": site, "Nav": n,
		"Waiting": map[string]any{"Added": "1 Jun 2026", "Clock": "10:00", "Snippet": "SNIPPET", "CanSetup": false}})
	for _, gone := range []string{"/setup", "SNIPPET", "tracking code"} {
		if strings.Contains(page, gone) {
			t.Errorf("without Setup, the page still has %q", gone)
		}
	}
	if !strings.Contains(page, "nothing has been recorded yet. The first visit appears here") {
		t.Error("the waiting page lost its sentence")
	}
	if n := nav(site, "overview", true); n["CanSetup"] != true {
		t.Error("nav does not carry CanSetup")
	}

	page = render("sites.html", map[string]any{"Base": srv.base(nil, "x"), "SparkDays": sparkDays, "CanAdd": false})
	if !strings.Contains(page, "Ask an administrator for access.") || strings.Contains(page, "goodwill site add") {
		t.Error("someone with no sites, who cannot add one, is told how to add one")
	}
	page = render("sites.html", map[string]any{"Base": srv.base(nil, "x"), "SparkDays": sparkDays, "CanAdd": true})
	if !strings.Contains(page, `goodwill site add --name "My site" --domains example.com`) {
		t.Error("the empty list of sites does not say how to add one")
	}
}

func TestNetworkPanels(t *testing.T) {
	c, st, site := setup(t)
	c.login()
	for i, e := range []*store.Event{
		{TZ: "Europe/London", Network: "Example Telecom", HTTP: "HTTP/3", TLS: "TLSv1.3", Colo: "LHR"},
		{TZ: "Europe/Paris", Network: "Example Telecom", HTTP: "HTTP/2", TLS: "TLSv1.3", Colo: "CDG"},
	} {
		e.SiteID, e.TS, e.LocalDay, e.LocalHour, e.Kind = site.ID, now.Add(-time.Minute).Unix()+int64(i), 20260615, 14, store.KindPageview
		e.Visitor, e.Visit, e.Path = []byte{byte(i), 9, 9, 9, 9, 9, 9, 9}, []byte{byte(i), 8, 8, 8, 8, 8, 8, 8}, "/net"
		st.Enqueue(e)
	}
	st.Flush()
	get := func(path string, hx bool) string {
		t.Helper()
		var hdr map[string]string
		if hx {
			hdr = map[string]string{"HX-Request": "true"}
		}
		w := c.do("GET", path, nil, hdr)
		if w.Code != 200 {
			t.Fatalf("%s: status %d", path, w.Code)
		}
		return w.Body.String()
	}
	has := func(what, page string, wants ...string) {
		t.Helper()
		for _, s := range wants {
			if !strings.Contains(page, s) {
				t.Errorf("%s: missing %q", what, s)
			}
		}
	}

	page := get("/sites/1?period=today", false)
	has("overview", page, `<section class="panel" id="p-network" aria-label="Network"><h2>Network</h2>`,
		`<div class="pivot" role="tablist" aria-label="Network">`, ">Operators</button>", ">HTTP</button>", ">TLS</button>", ">Data centres</button>",
		`<span>Network</span><span>Visitors</span>`, "Example Telecom", `href="/sites/1?f=network%3AExample&#43;Telecom&amp;period=today"`,
		">Timezones</button>")
	// Technology, then Network, then Events; event properties in a row of their own at the end.
	order := []string{`id="p-pages"`, `id="p-sources"`, `id="p-locations"`, `id="p-tech"`, `id="p-network"`, `id="p-events"`, `id="p-props"`}
	last := -1
	for _, id := range order {
		i := strings.Index(page, id)
		if i < last {
			t.Errorf("%s is out of order", id)
		}
		last = i
	}

	for dim, wants := range map[string][]string{
		"timezone": {"<span>Timezone</span>", "Europe/London", "Europe/Paris", `aria-label="Timezones"`, `id="p-locations"`},
		"http":     {"<span>HTTP</span>", "HTTP/3", "HTTP/2", `aria-label="HTTP"`, `id="p-network"`},
		"tls":      {"<span>TLS</span>", "TLSv1.3", `id="p-network"`},
		"colo":     {"<span>Data centre</span>", "LHR", "CDG", `aria-label="Data centres"`, `id="p-network"`},
	} {
		has(dim, get("/sites/1/panel?dim="+dim+"&period=today", false), wants...)
	}
	// The timezone is not looked up in the location data, so it carries no credit for it.
	if strings.Contains(get("/sites/1/panel?dim=timezone&period=today", true), "Geo credit") {
		t.Error("the timezones carry the location credit")
	}
	has("filter", get("/sites/1?period=today&f=colo:LHR", false), "Data centre: LHR", `<span class="v num">1</span>`)
	has("realtime", get("/sites/1/realtime", false), `<span class="d">Example Telecom</span>`)
}

func TestTheme(t *testing.T) {
	c, _, _ := setup(t)
	theme := func(page string) string {
		if m := regexp.MustCompile(`<html lang="en"( data-theme="([a-z]+)")?>`).FindStringSubmatch(page); m != nil {
			return m[2]
		}
		return "no html element"
	}
	pressed := func(page string) string {
		var out []string
		for _, m := range regexp.MustCompile(`name="theme" value="([a-z]+)" aria-pressed="true"`).FindAllStringSubmatch(page, -1) {
			out = append(out, m[1])
		}
		return strings.Join(out, ",")
	}
	var cookie *http.Cookie
	get := func(path string) string {
		t.Helper()
		hdr := map[string]string{}
		if cookie != nil {
			hdr["Cookie"] = cookie.Name + "=" + cookie.Value
		}
		return c.do("GET", path, nil, hdr).Body.String()
	}
	choose := func(value string, hdr map[string]string) *httptest.ResponseRecorder {
		t.Helper()
		return c.do("POST", "/theme", url.Values{"theme": {value}}, hdr)
	}

	// The sign-in page follows the system until a choice is made; no word "Theme" is shown.
	page := get("/login")
	if theme(page) != "" || pressed(page) != "auto" {
		t.Errorf("sign-in page before a choice: theme %q, pressed %q", theme(page), pressed(page))
	}
	if !strings.Contains(page, `<form class="themes" method="post" action="/theme"><span class="pivot" role="group" aria-label="Theme">`) ||
		strings.Contains(page, ">Theme<") {
		t.Error("the theme switch is missing from the sign-in page, or it shows a label")
	}

	w := choose("dark", map[string]string{"Referer": "http://example.com/sites/1?period=30d&f=path%3A%2Fpricing"})
	if w.Code != http.StatusSeeOther || w.Header().Get("Location") != "/sites/1?period=30d&f=path%3A%2Fpricing" {
		t.Errorf("choosing dark: status %d, location %q", w.Code, w.Header().Get("Location"))
	}
	for _, ck := range w.Result().Cookies() {
		if ck.Name == "gw_theme" {
			cookie = ck
		}
	}
	if cookie == nil || cookie.Value != "dark" || !cookie.HttpOnly || cookie.SameSite != http.SameSiteLaxMode || cookie.Path != "/" ||
		cookie.MaxAge != 400*86400 || cookie.Secure {
		t.Fatalf("theme cookie: %+v", cookie)
	}
	page = get("/login")
	if theme(page) != "dark" || pressed(page) != "dark" {
		t.Errorf("sign-in page in dark: theme %q, pressed %q", theme(page), pressed(page))
	}
	c.login()
	for _, path := range []string{"/", "/sites/1", "/sites/1/realtime", "/sites/1/setup", "/sites/1/panel?dim=path", "/nope"} {
		if page := get(path); theme(page) != "dark" || pressed(page) != "dark" {
			t.Errorf("%s in dark: theme %q, pressed %q", path, theme(page), pressed(page))
		}
	}
	cookie.Value = "light"
	if page := get("/"); theme(page) != "light" || pressed(page) != "light" {
		t.Errorf("light: theme %q, pressed %q", theme(page), pressed(page))
	}
	// Anything else in the cookie is no choice at all.
	cookie.Value = `"><script>`
	if page := get("/"); theme(page) != "" || pressed(page) != "auto" {
		t.Errorf("a bad cookie: theme %q, pressed %q", theme(page), pressed(page))
	}

	// "Auto" forgets the choice.
	w = choose("auto", map[string]string{"Referer": "http://example.com/"})
	var cleared bool
	for _, ck := range w.Result().Cookies() {
		cleared = cleared || (ck.Name == "gw_theme" && ck.MaxAge < 0 && ck.Value == "")
	}
	if w.Code != http.StatusSeeOther || !cleared {
		t.Errorf("choosing auto: status %d, cookie cleared %v", w.Code, cleared)
	}
	if w := choose("purple", nil); !strings.Contains(w.Header().Get("Set-Cookie"), "Max-Age=0") {
		t.Errorf("an unknown theme was kept: %q", w.Header().Get("Set-Cookie"))
	}

	// Back to the page it came from only when that page is ours.
	for referer, want := range map[string]string{
		"":                                       "/",
		"https://elsewhere.example/sites/1":      "/",
		"http://example.com//elsewhere.example/": "/",
		"http://example.com/login?why=out":       "/login?why=out",
		"::not a url":                            "/",
	} {
		hdr := map[string]string{"Origin": "http://example.com"}
		if referer != "" {
			hdr["Referer"] = referer
		}
		if w := choose("light", hdr); w.Code != http.StatusSeeOther || w.Header().Get("Location") != want {
			t.Errorf("referer %q: status %d, location %q, want %q", referer, w.Code, w.Header().Get("Location"), want)
		}
	}
	// A form on another site cannot set it.
	if w := choose("dark", map[string]string{"Origin": "https://elsewhere.example"}); w.Code != http.StatusForbidden || w.Header().Get("Set-Cookie") != "" {
		t.Errorf("cross-site theme: status %d", w.Code)
	}

	// With cookies marked HTTPS-only in the configuration, this one is too.
	_, st, _ := setup(t)
	srv, err := New(st, &auth.Sessions{Store: st, Secure: true}, "test", GeoCredit{}, "")
	if err != nil {
		t.Fatal(err)
	}
	secure := &client{t: t, h: srv.Routes()}
	if w := secure.do("POST", "/theme", url.Values{"theme": {"dark"}}, nil); !strings.Contains(w.Header().Get("Set-Cookie"), "; Secure") {
		t.Errorf("secure theme cookie: %q", w.Header().Get("Set-Cookie"))
	}
}

func TestChart(t *testing.T) {
	loc, _ := time.LoadLocation("Europe/London")
	p := parsePeriod(url.Values{"period": {"7d"}}, loc, now)
	cur := map[bkey]store.Stats{{20260615, -1}: {Views: 30, Visitors: 12}, {20260610, -1}: {Views: 8, Visitors: 4}}
	prev := map[bkey]store.Stats{{20260608, -1}: {Views: 50, Visitors: 20}}
	c := buildChart(p, "visitors", now, cur, prev)
	if c.Title != "Visitors per day" || len(c.Slots) != 7 || c.PrevLabel != "7 days before" || c.PartialLabel != "Today so far" {
		t.Errorf("chart: %q, %d slots, %q, %q", c.Title, len(c.Slots), c.PrevLabel, c.PartialLabel)
	}
	// The scale reaches the tallest bar of either period, in steps people count in.
	if got := c.YTicks[len(c.YTicks)-1].Label; got != "20" || len(c.YTicks) != 5 {
		t.Errorf("top of the scale %q with %d marks", got, len(c.YTicks))
	}
	last := c.Slots[6]
	if last.Label != "Mon 15 Jun (today, so far)" || last.Now != "12 visitors · 30 page views" || last.Prev != "7 days before: 20" {
		t.Errorf("today's bar: %+v", last)
	}
	if len(c.CurBars) != 2 || !c.CurBars[1].Partial || c.CurBars[1].H != "60.000%" || len(c.PrevBars) != 1 || c.PrevBars[0].H != "100.000%" {
		t.Errorf("bars: %+v %+v", c.CurBars, c.PrevBars)
	}
	if c.Future {
		t.Error("a period that ends today has nothing still to come")
	}
	if x := c.XTicks[len(c.XTicks)-1]; x.Label != "today" || x.Class != "narrow strong end" {
		t.Errorf("last label: %+v", x)
	}

	// The previous period is cut where this one has got to.
	if cut := cutOfPrevious(p, now); cut.Format("2006-01-02 15:04") != "2026-06-08 14:30" {
		t.Errorf("cut of the previous period: %v", cut)
	}
	for m, want := range map[string]string{"duration": "1m 30s", "bounce": "25%", "visits": "4"} {
		if got := showMeasure(m, measureOf(m, store.Stats{Visits: 4, Bounces: 1, Duration: 360})); got != want {
			t.Errorf("%s: %q, want %q", m, got, want)
		}
	}
	if change, dir := pointsChange(store.Stats{Visits: 100, Bounces: 41}, store.Stats{Visits: 100, Bounces: 40}); change != "up 1 point" || dir != "up" {
		t.Errorf("bounce rate from 40%% to 41%%: %q %q", change, dir)
	}
	for _, c := range []struct {
		query, want string
	}{
		{"period=yesterday", "Sun 14 Jun 2026"},
		{"period=custom&from=2025-12-30&to=2026-01-02", "30 Dec 2025 to 2 Jan 2026"},
		{"period=custom&from=2026-05-30&to=2026-06-02", "30 May to 2 Jun 2026"},
	} {
		q, _ := url.ParseQuery(c.query)
		if got := rangeText(parsePeriod(q, loc, now), now); got != c.want {
			t.Errorf("%s: %q, want %q", c.query, got, c.want)
		}
	}
}

func TestPeriods(t *testing.T) {
	loc, _ := time.LoadLocation("Europe/London")
	cases := []struct {
		query      string
		start, end string
		days       int
		hourly     bool
	}{
		// 13:30 UTC is 14:30 in London, still 15 June.
		{"period=today", "2026-06-15", "2026-06-16", 1, true},
		{"period=yesterday", "2026-06-14", "2026-06-15", 1, true},
		{"", "2026-06-09", "2026-06-16", 7, false},
		{"period=30d", "2026-05-17", "2026-06-16", 30, false},
		{"period=12m", "2025-06-16", "2026-06-16", 365, false},
		{"period=custom&from=2026-03-28&to=2026-03-29", "2026-03-28", "2026-03-30", 2, true},
	}
	for _, c := range cases {
		q, _ := url.ParseQuery(c.query)
		p := parsePeriod(q, loc, now)
		if got := p.Start.Format(dateLayout); got != c.start {
			t.Errorf("%q: start %s, want %s", c.query, got, c.start)
		}
		if got := p.End.Format(dateLayout); got != c.end {
			t.Errorf("%q: end %s, want %s", c.query, got, c.end)
		}
		if p.days() != c.days || p.Hourly != c.hourly {
			t.Errorf("%q: days %d hourly %v, want %d %v", c.query, p.days(), p.Hourly, c.days, c.hourly)
		}
		if p.Start.Hour() != 0 || p.Start.Location() != loc {
			t.Errorf("%q: start %v is not local midnight", c.query, p.Start)
		}
		prev := p.previous()
		if !prev.End.Equal(p.Start) || prev.days() != p.days() {
			t.Errorf("%q: previous period %v to %v", c.query, prev.Start, prev.End)
		}
	}
}

func TestFormatting(t *testing.T) {
	for in, want := range map[int64]string{0: "0", 999: "999", 1000: "1,000", 1234567: "1,234,567", -4200: "-4,200"} {
		if got := formatInt(in); got != want {
			t.Errorf("formatInt(%d) = %q", in, got)
		}
	}
	for in, want := range map[float64]string{3: "3", 29.5: "29.5", 1234.25: "1,234.25", 2.0 / 3: "0.67"} {
		if got := formatFloat(in); got != want {
			t.Errorf("formatFloat(%v) = %q, want %q", in, got, want)
		}
	}
	for in, want := range map[float64]string{0: "0s", 59.4: "59s", 61: "1m 01s", 3725: "1h 02m"} {
		if got := formatDuration(in); got != want {
			t.Errorf("formatDuration(%v) = %q, want %q", in, got, want)
		}
	}
	if d, dir, good := delta(150, 100, true); d != "50%" || dir != "up" || !good {
		t.Errorf("delta up: %s %s %v", d, dir, good)
	}
	if d, dir, good := delta(0.6, 0.4, false); d != "50%" || dir != "up" || good {
		t.Errorf("a rising bounce rate should be marked as bad: %s %s %v", d, dir, good)
	}
	if d, _, _ := delta(5, 0, true); d != "" {
		t.Errorf("no earlier data should give no delta, got %q", d)
	}
}
