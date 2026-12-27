package dashboard

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/jason-chao/goodwill/go/internal/auth"
	"github.com/jason-chao/goodwill/go/internal/store"
)

func TestNeedOf(t *testing.T) {
	for path, want := range map[string]need{
		"/":                       {who: "anyone"},
		"/sites/1":                {who: "site", site: 1, level: store.LevelViewer},
		"/sites/12/panel":         {who: "site", site: 12, level: store.LevelViewer},
		"/sites/1/realtime/data":  {who: "site", site: 1, level: store.LevelViewer},
		"/sites/1/setup":          {who: "site", site: 1, level: store.LevelManager},
		"/sites/1/setup/anything": {who: "site", site: 1, level: store.LevelManager},
		"/sites/1/setupx":         {who: "site", site: 1, level: store.LevelViewer},
		// An address that names no site that could exist asks for a site nobody has.
		"/sites/":                  {who: "site", level: store.LevelViewer},
		"/sites/01":                {who: "site", level: store.LevelViewer},
		"/sites/+1":                {who: "site", level: store.LevelViewer},
		"/sites/1e0":               {who: "site", level: store.LevelViewer},
		"/sites/0":                 {who: "site", level: store.LevelViewer},
		"/sites/99999999999999999": {who: "site", level: store.LevelViewer},
		"/sites/-1/setup":          {who: "site", level: store.LevelManager},
		// Everything not named is for administrators.
		"/sites":       {who: "admin"},
		"/settings":    {who: "admin"},
		"/Sites/1":     {who: "admin"},
		"//sites/1":    {who: "admin"},
		"/anything/at": {who: "admin"},
		"":             {who: "admin"},
	} {
		if got := needOf(path); got != want {
			t.Errorf("needOf(%q) = %+v, want %+v", path, got, want)
		}
	}
}

// people makes one account of every kind there is, around two sites, and
// returns a signed-in client for each. "out" has no session.
func people(t *testing.T) (map[string]*client, *store.Site, *store.Site) {
	t.Helper()
	who, _, one, two := everyone(t)
	return who, one, two
}

func peopleAndStore(t *testing.T) (map[string]*client, *store.Store, *store.Site) {
	t.Helper()
	who, st, one, _ := everyone(t)
	return who, st, one
}

func everyone(t *testing.T) (map[string]*client, *store.Store, *store.Site, *store.Site) {
	t.Helper()
	admin, st, one := setup(t)
	admin.login()
	two := &store.Site{Name: "Second site", Timezone: "UTC", SaltInterval: "day", Settings: store.DefaultSettings()}
	if err := st.CreateSite(two); err != nil {
		t.Fatal(err)
	}
	hash, _ := auth.HashPassword("correct-horse-battery")
	who := map[string]*client{"admin": admin, "out": {t: t, h: admin.h}}
	for name, grant := range map[string]func(){
		"nobody":  func() {},
		"viewer":  func() { st.GrantSite("viewer", one.ID, store.LevelViewer) },
		"manager": func() { st.GrantSite("manager", one.ID, store.LevelManager) },
		"other":   func() { st.GrantSite("other", two.ID, store.LevelManager) },
	} {
		if made, err := st.UpsertUser(name, hash); err != nil || made {
			t.Fatalf("user %s: made administrator = %v, err %v", name, made, err)
		}
		grant()
		c := &client{t: t, h: admin.h}
		w := c.do("POST", "/login", url.Values{"username": {name}, "password": {"correct-horse-battery"}}, nil)
		if w.Code != http.StatusSeeOther || c.cookie == nil {
			t.Fatalf("login as %s: status %d", name, w.Code)
		}
		who[name] = c
	}
	return who, st, one, two
}

// The grid: what each kind of person gets from each address. A page added to
// the list of pages fails this test until it is given a line here.
func TestWhoGetsWhat(t *testing.T) {
	who, _, _ := people(t)
	kinds := []string{"out", "nobody", "other", "viewer", "manager", "admin"}
	const (
		everyone = "303 200 200 200 200 200" // anyone signed in
		viewers  = "303 404 404 200 200 200" // the site's viewers and up
		managers = "303 404 404 404 200 200" // the site's managers and up
		none     = "303 404 404 404 404 404" // nothing there for anyone
	)
	grid := map[string]struct{ path, want string }{
		"GET /{$}":                      {"/", everyone},
		"GET /sites/{id}":               {"/sites/1", viewers},
		"GET /sites/{id}/panel":         {"/sites/1/panel?dim=path", viewers},
		"GET /sites/{id}/event":         {"/sites/1/event?name=signup", viewers},
		"GET /sites/{id}/realtime":      {"/sites/1/realtime", viewers},
		"GET /sites/{id}/realtime/data": {"/sites/1/realtime/data", viewers},
		"GET /sites/{id}/setup":         {"/sites/1/setup", managers},
	}
	check := func(path, want string) {
		t.Helper()
		for i, code := range strings.Fields(want) {
			if got := who[kinds[i]].do("GET", path, nil, nil).Code; itoa(int64(got)) != code {
				t.Errorf("%s as %s: status %d, want %s", path, kinds[i], got, code)
			}
		}
	}
	for _, p := range pages {
		line, ok := grid[p.pattern]
		if !ok {
			t.Errorf("page %q is not in the grid: say who may have it", p.pattern)
			continue
		}
		check(line.path, line.want)
	}
	if len(grid) != len(pages) {
		t.Errorf("the grid has %d lines for %d pages", len(grid), len(pages))
	}

	// A site that does not exist, addresses written oddly, and addresses
	// nobody has made a page for.
	for _, path := range []string{
		"/sites/99", "/sites/99/setup", "/sites/99/realtime/data", "/sites/0", "/sites/01", "/sites/+1", "/sites/1e0",
		"/sites/1.0", "/sites/%31", "/sites/1%2Fsetup", "/sites/1/Setup", "/sites/1/setup/people", "/sites/1/nothing",
		"/sites", "/settings", "/settings/people", "/Sites/1", "/sites/99999999999999999999", "/nothing/here",
	} {
		check(path, none)
	}
}

// Whoever may not have a page is told exactly what they would be told if it
// were not there.
func TestRefusalLooksLikeNothingThere(t *testing.T) {
	who, _, _ := people(t)
	for name, pairs := range map[string][][2]string{
		"nobody": {{"/sites/1", "/sites/99"}, {"/sites/1/setup", "/sites/99/setup"}, {"/sites/1/realtime/data", "/sites/99/realtime/data"}},
		"other":  {{"/sites/1", "/sites/99"}, {"/sites/1/panel?dim=path", "/sites/99/panel?dim=path"}},
		"viewer": {{"/sites/1/setup", "/sites/99/setup"}, {"/sites/2", "/sites/99"}},
	} {
		for _, pair := range pairs {
			refused, missing := who[name].do("GET", pair[0], nil, nil), who[name].do("GET", pair[1], nil, nil)
			if refused.Code != http.StatusNotFound || refused.Body.String() != missing.Body.String() {
				t.Errorf("%s: %s (status %d) does not read like %s", name, pair[0], refused.Code, pair[1])
			}
			for k := range missing.Header() {
				if k != "Date" && refused.Header().Get(k) != missing.Header().Get(k) {
					t.Errorf("%s: header %s differs between %s and %s", name, k, pair[0], pair[1])
				}
			}
		}
	}
}

func TestEachPersonSeesOnlyTheirSites(t *testing.T) {
	who, one, two := people(t)
	first, second := "Demo &lt;site&gt;", two.Name
	for name, want := range map[string][2]bool{
		"admin": {true, true}, "viewer": {true, false}, "manager": {true, false}, "other": {false, true}, "nobody": {false, false},
	} {
		body := who[name].do("GET", "/", nil, nil).Body.String()
		if got := [2]bool{strings.Contains(body, first), strings.Contains(body, second)}; got != want {
			t.Errorf("%s: sites listed (first, second) = %v, want %v", name, got, want)
		}
	}
	// Someone with no sites is not told how to add one: they cannot.
	if body := who["nobody"].do("GET", "/", nil, nil).Body.String(); strings.Contains(body, "goodwill site add") || !strings.Contains(body, "administrator") {
		t.Error("someone with no sites is not pointed to an administrator")
	}

	// A viewer is shown neither the way to setup nor what setup holds.
	for _, path := range []string{"/sites/1", "/sites/1/realtime", "/sites/1/panel?dim=path", "/sites/1/event?name=signup"} {
		body := who["viewer"].do("GET", path, nil, nil).Body.String()
		if strings.Contains(body, "/setup") || strings.Contains(body, one.PublicID) {
			t.Errorf("viewer: %s shows setup or the website ID", path)
		}
	}
	if body := who["manager"].do("GET", "/sites/1", nil, nil).Body.String(); !strings.Contains(body, "/sites/1/setup") {
		t.Error("manager: no link to setup")
	}
	// A site's page names no other site, least of all another team's.
	if body := who["viewer"].do("GET", "/sites/1", nil, nil).Body.String(); strings.Contains(body, second) {
		t.Error("viewer: another team's site is named on the page")
	}
}

// A change made from the command line reaches a signed-in person on their
// next page.
func TestChangesTakeEffectAtOnce(t *testing.T) {
	who, st, _ := peopleAndStore(t)
	get := func() int { return who["viewer"].do("GET", "/sites/1", nil, nil).Code }
	if get() != http.StatusOK {
		t.Fatal("viewer cannot see the site to begin with")
	}
	st.RevokeSite("viewer", 1)
	if get() != http.StatusNotFound {
		t.Error("a revoked site is still shown")
	}
	st.SetAdmin("viewer", true)
	if get() != http.StatusOK || who["viewer"].do("GET", "/sites/1/setup", nil, nil).Code != http.StatusOK {
		t.Error("a new administrator does not see the site and its setup")
	}
	st.RemoveUser("viewer")
	if w := who["viewer"].do("GET", "/sites/1", nil, nil); w.Code != http.StatusSeeOther {
		t.Errorf("a removed user got status %d, want to be sent to sign in", w.Code)
	}
}
