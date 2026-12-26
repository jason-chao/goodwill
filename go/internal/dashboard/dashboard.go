// Package dashboard serves the private web interface.
package dashboard

import (
	"bytes"
	"errors"
	"html/template"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jason-chao/goodwill/go/internal/auth"
	"github.com/jason-chao/goodwill/go/internal/store"
	"github.com/jason-chao/goodwill/go/web"
)

// Server serves the dashboard.
type Server struct {
	store    *store.Store
	sessions *auth.Sessions
	tmpl     *template.Template
	static   http.Handler
	version  string
	geo      GeoCredit
	public   string

	// Now is the clock; tests replace it.
	Now func() time.Time
}

// GeoCredit is the attribution a location database asks for. It is shown
// next to location data only, on the pages that display it.
type GeoCredit struct {
	Text string
	URL  string // optional link
}

// New builds the dashboard. geo is the credit for the location database in
// use; leave it empty if none is needed.
//
// publicURL is the address visitors' browsers reach the public listener at;
// it is only used to fill in the tracking snippet.
func New(st *store.Store, sessions *auth.Sessions, version string, geo GeoCredit, publicURL string) (*Server, error) {
	tmpl, err := template.New("").Funcs(funcs).ParseFS(web.FS, "templates/*.html")
	if err != nil {
		return nil, err
	}
	static, err := fs.Sub(web.FS, "static")
	if err != nil {
		return nil, err
	}
	return &Server{
		store: st, sessions: sessions, tmpl: tmpl, version: version, geo: geo,
		public: strings.TrimRight(publicURL, "/"),
		static: http.StripPrefix("/static/", http.FileServerFS(static)),
		Now:    time.Now,
	}, nil
}

// pages are the addresses that need a session. Each is registered through
// the gate, and each is listed in the grid in gate_test.go, which says what
// every kind of person gets from it.
var pages = []struct {
	pattern string
	fn      func(*Server, *ctx)
}{
	{"GET /{$}", (*Server).sites},
	{"GET /sites/{id}", (*Server).site},
	{"GET /sites/{id}/panel", (*Server).panel},
	{"GET /sites/{id}/event", (*Server).eventProps},
	{"GET /sites/{id}/realtime", (*Server).realtime},
	{"GET /sites/{id}/realtime/data", (*Server).realtimeData},
	{"GET /sites/{id}/setup", (*Server).setup},
}

// Routes returns the admin mux.
func (s *Server) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /static/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "public, max-age=3600")
		s.static.ServeHTTP(w, r)
	}))
	mux.HandleFunc("GET /login", s.loginForm)
	mux.HandleFunc("POST /login", s.login)
	mux.HandleFunc("POST /logout", s.logout)
	mux.HandleFunc("POST /theme", s.theme)
	for _, p := range pages {
		mux.HandleFunc(p.pattern, s.user(func(c *ctx) { p.fn(s, c) }))
	}
	// Anything else.
	mux.HandleFunc("/", s.user(func(c *ctx) { s.notFound(c.w, c.r) }))
	return headers(mux)
}

func headers(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("X-Robots-Tag", "noindex")
		next.ServeHTTP(w, r)
	})
}

type ctx struct {
	w    http.ResponseWriter
	r    *http.Request
	sess *store.AuthSession

	// Filled in by the gate: the sites this person may see and, on a site's
	// page, the site and what the person is to it.
	sites []*store.Site
	site  *store.Site
	level string
}

// user wraps a handler that needs a signed-in session.
func (s *Server) user(fn func(c *ctx)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := s.sessions.Current(r)
		if sess == nil {
			if partial(r) {
				w.Header().Set("HX-Redirect", "/login")
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			http.Redirect(w, r, "/login", http.StatusSeeOther)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		all, err := s.store.Sites()
		if err != nil {
			s.fail(w, err)
			return
		}
		ok, mine, site, level := admit(sess, r.URL.Path, all)
		// An address written with needless escapes ("/sites/%31") could mean
		// one thing to the gate and another to the router. None of ours is
		// written that way, so there is nothing at such an address.
		if !ok || r.URL.RawPath != "" {
			s.notFound(w, r)
			return
		}
		fn(&ctx{w: w, r: r, sess: sess, sites: mine, site: site, level: level})
	}
}

// partial reports whether the request was made by htmx for a part of a page,
// rather than by a browser for a whole one.
func partial(r *http.Request) bool { return r.Header.Get("HX-Request") != "" }

// ---- Light or dark ----

// themeCookie remembers the theme chosen in the footer. It belongs to the
// browser alone, and has nothing to do with who is signed in.
const themeCookie = "gw_theme"

// themeOf is the theme the browser chose: "light", "dark", or "" to follow
// the system.
func themeOf(r *http.Request) string {
	if c, err := r.Cookie(themeCookie); err == nil && (c.Value == "light" || c.Value == "dark") {
		return c.Value
	}
	return ""
}

type themeChoice struct {
	Value, Label string
	Pressed      bool
}

func (s *Server) theme(w http.ResponseWriter, r *http.Request) {
	if !auth.SameOrigin(r) {
		http.Error(w, "cross-site request refused", http.StatusForbidden)
		return
	}
	ck := &http.Cookie{Name: themeCookie, Path: "/", MaxAge: -1, HttpOnly: true, Secure: s.sessions.Secure, SameSite: http.SameSiteLaxMode}
	if t := r.PostFormValue("theme"); t == "light" || t == "dark" {
		ck.Value, ck.MaxAge = t, 400*86400
	}
	http.SetCookie(w, ck)
	// Back to the page the choice was made on, if that page is one of ours.
	back := "/"
	if from, err := url.Parse(r.Header.Get("Referer")); err == nil && from.Host == r.Host &&
		strings.HasPrefix(from.Path, "/") && !strings.HasPrefix(from.Path, "//") && !strings.Contains(from.Path, `\`) {
		back = (&url.URL{Path: from.Path, RawQuery: from.RawQuery}).String()
	}
	http.Redirect(w, r, back, http.StatusSeeOther)
}

// base is the data every full page needs.
type base struct {
	Title    string
	Username string
	CSRF     string
	Version  string
	Theme    string // "light", "dark", or empty to follow the system
	Themes   []themeChoice
	// Bleed pages lay themselves out from edge to edge, without the top bar.
	Bleed bool
}

func (s *Server) base(c *ctx, title string) base {
	b := base{Title: title, Version: s.version}
	if c != nil && c.sess != nil {
		b.Username, b.CSRF = c.sess.Username, c.sess.CSRF
	}
	if c != nil && c.r != nil {
		b.Theme = themeOf(c.r)
	}
	b.Themes = []themeChoice{{"auto", "Auto", b.Theme == ""}, {"light", "Light", b.Theme == "light"}, {"dark", "Dark", b.Theme == "dark"}}
	return b
}

func (s *Server) render(w http.ResponseWriter, status int, name string, data any) {
	var buf bytes.Buffer
	if err := s.tmpl.ExecuteTemplate(&buf, name, data); err != nil {
		slog.Error("rendering failed", "template", name, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	// What a page shows is for one person, in the theme they chose.
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	buf.WriteTo(w)
}

func (s *Server) fail(w http.ResponseWriter, err error) {
	slog.Error("dashboard request failed", "err", err)
	http.Error(w, "internal error", http.StatusInternalServerError)
}

// notFound answers a request for something that is not there, or that this
// person may not see. A part of a page gets a line of text, which htmx leaves
// unshown; a browser gets a page with a way onward.
func (s *Server) notFound(w http.ResponseWriter, r *http.Request) {
	if partial(r) {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	s.render(w, http.StatusNotFound, "problem.html", map[string]any{
		"Base": s.base(&ctx{w: w, r: r, sess: s.sessions.Current(r)}, "There is nothing at this address"),
	})
}

// Why the sign-in page is being shown, when it was not asked for.
var signInWhy = map[string]string{"out": "You have signed out."}

func (s *Server) loginPage(w http.ResponseWriter, r *http.Request, status int, data map[string]any) {
	b := s.base(&ctx{w: w, r: r}, "Sign in")
	b.Bleed = true
	data["Base"] = b
	s.render(w, status, "login.html", data)
}

func (s *Server) loginForm(w http.ResponseWriter, r *http.Request) {
	if s.sessions.Current(r) != nil {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	s.loginPage(w, r, http.StatusOK, map[string]any{"Why": signInWhy[r.URL.Query().Get("why")]})
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	if !auth.SameOrigin(r) {
		http.Error(w, "cross-site request refused", http.StatusForbidden)
		return
	}
	username := strings.TrimSpace(r.PostFormValue("username"))
	err := s.sessions.Login(w, username, r.PostFormValue("password"))
	if err == nil {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	}
	status, msg := http.StatusUnauthorized, err.Error()
	if !errors.Is(err, auth.ErrBadLogin) && !errors.Is(err, auth.ErrThrottled) {
		slog.Error("sign-in failed", "err", err)
		status, msg = http.StatusInternalServerError, "Something went wrong. Check the server log."
	} else {
		msg = strings.ToUpper(msg[:1]) + msg[1:] + "."
	}
	s.loginPage(w, r, status, map[string]any{"Error": msg, "Username": username})
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	sess := s.sessions.Current(r)
	if !auth.SameOrigin(r) || !auth.CheckCSRF(sess, r) {
		http.Error(w, "cross-site request refused", http.StatusForbidden)
		return
	}
	s.sessions.Logout(w, r)
	http.Redirect(w, r, "/login?why=out", http.StatusSeeOther)
}

// siteFor returns the site named in the URL. The gate has already found it
// and checked that it is this person's; a page never looks a site up itself.
func (s *Server) siteFor(c *ctx) *store.Site {
	if c.site == nil {
		s.notFound(c.w, c.r)
	}
	return c.site
}

// sitesFor lists the sites this person may see, for the list of sites and
// the row of sites at the top of a site's pages.
func (s *Server) sitesFor(c *ctx) ([]*store.Site, error) {
	return c.sites, nil
}

// canSetup reports whether this person may open the site's setup page.
func canSetup(c *ctx) bool {
	return store.AtLeast(c.level, store.LevelManager)
}

func (s *Server) sites(c *ctx) {
	sites, err := s.sitesFor(c)
	if err != nil {
		s.fail(c.w, err)
		return
	}
	now := s.Now()
	cards := make([]siteCard, 0, len(sites))
	for _, site := range sites {
		card, err := s.siteCard(site, now)
		if err != nil {
			s.fail(c.w, err)
			return
		}
		cards = append(cards, card)
	}
	s.render(c.w, http.StatusOK, "sites.html", map[string]any{
		"Base": s.base(c, "Sites"), "Cards": cards, "SparkDays": sparkDays,
		// Whether this person is one who adds sites, from the command line.
		"CanAdd": c.sess.Admin,
	})
}

type siteLink struct {
	Name    string
	URL     string
	Current bool
}

// nav is what the top of a site's pages needs: the site, the part of it on
// show, and whether this person is shown its Setup.
func nav(site *store.Site, tab string, canSetup bool) map[string]any {
	return map[string]any{"Site": site, "Tab": tab, "CanSetup": canSetup}
}

// head adds the row of sites to nav. query is carried over to the other
// sites' overviews; from any other part of a site the row leads to the same
// part of the others, except from Setup, which not everyone has of every
// site.
func (s *Server) head(c *ctx, n map[string]any, query string) (map[string]any, error) {
	all, err := s.sitesFor(c)
	if err != nil {
		return nil, err
	}
	site, tab := n["Site"].(*store.Site), n["Tab"].(string)
	links := make([]siteLink, 0, len(all))
	for _, o := range all {
		u := "/sites/" + itoa(o.ID)
		switch {
		case tab == "realtime":
			u += "/realtime"
		case tab == "overview" && query != "":
			u += "?" + query
		}
		links = append(links, siteLink{o.Name, u, o.ID == site.ID})
	}
	n["Sites"] = links
	return n, nil
}

// everSeen reports whether the site has ever recorded anything.
func (s *Server) everSeen(site *store.Site) (bool, error) {
	return s.store.HasEvents(site.ID)
}

// publicURL is the address visitors' browsers reach this installation at,
// and whether it had to be made up because none is configured.
func (s *Server) publicURL() (string, bool) {
	if s.public == "" {
		return "https://stats.example.com", true
	}
	return s.public, false
}

func snippet(public string, site *store.Site) string {
	return `<script defer src="` + public + `/script.js" data-website-id="` + site.PublicID + `"></script>`
}

type propValue struct {
	store.PropValue
	Pct float64
}

type propView struct {
	store.Prop
	Values []propValue
}

// propsView is the inside of the "Event properties" panel: what was sent
// with one custom event.
func (s *Server) propsView(site *store.Site, v view, name string) (map[string]any, error) {
	data := map[string]any{"Name": name}
	if name == "" {
		return data, nil
	}
	props, err := s.store.EventProps(v.P.query(site.ID, v.Filters), name, 10)
	if err != nil {
		return nil, err
	}
	var out []propView
	for _, p := range props {
		pv := propView{Prop: p}
		var top int64
		for _, val := range p.Values {
			if val.Visitors > top {
				top = val.Visitors
			}
		}
		for _, val := range p.Values {
			w := 0.0
			if top > 0 {
				w = float64(val.Visitors) / float64(top) * 100
			}
			pv.Values = append(pv.Values, propValue{val, w})
		}
		out = append(out, pv)
	}
	data["Props"] = out
	return data, nil
}

func (s *Server) site(c *ctx) {
	site := s.siteFor(c)
	if site == nil {
		return
	}
	// Whether this person is shown the site's Setup, and its tracking code.
	canSetup := canSetup(c)
	now, loc := s.Now(), site.Location()
	v := parseView(c.r.URL.Query(), loc, now)
	p, base := v.P, "/sites/"+itoa(site.ID)
	none := ""
	// The same period and measure of another site; its filters would name
	// things that site may not have.
	head, err := s.head(c, nav(site, "overview", canSetup), v.query(change{NoFilters: true, Event: &none}))
	if err != nil {
		s.fail(c.w, err)
		return
	}
	data := map[string]any{"Base": s.base(c, site.Name), "Site": site, "Nav": head}

	cur, err := s.store.Stats(p.query(site.ID, v.Filters))
	if err != nil {
		s.fail(c.w, err)
		return
	}
	if cur.Views == 0 && cur.Visitors == 0 && len(v.Filters) == 0 {
		seen, err := s.everSeen(site)
		if err != nil {
			s.fail(c.w, err)
			return
		}
		if !seen {
			public, _ := s.publicURL()
			data["Waiting"] = map[string]any{
				"Added": time.Unix(site.CreatedAt, 0).In(loc).Format("2 Jan 2006"), "Clock": clock(now, loc),
				"Snippet": snippet(public, site), "CanSetup": canSetup,
			}
			s.render(c.w, http.StatusOK, "site.html", data)
			return
		}
	}

	// A period still running is compared with as much of the one before as
	// has gone by of this one.
	before, visits := p.previous(), needsVisits(v.Measure)
	until := before.End
	if p.running(now) {
		until = cutOfPrevious(p, now)
	}
	bq := before.query(site.ID, v.Filters)
	bq.To = until.Unix()
	prev, err := s.store.Stats(bq)
	if err != nil {
		s.fail(c.w, err)
		return
	}
	series, err := s.readMeasures(site.ID, v.Filters, p, visits, now.Add(time.Second))
	if err != nil {
		s.fail(c.w, err)
		return
	}
	prevSeries, err := s.readMeasures(site.ID, v.Filters, before, visits, until)
	if err != nil {
		s.fail(c.w, err)
		return
	}
	rt, err := s.store.Realtime(site.ID, now.Unix())
	if err != nil {
		s.fail(c.w, err)
		return
	}
	minutes, _, _ := minuteBars(rt.Minutes, now, loc)

	var panels []panelView
	for _, def := range cardDefs {
		pv, err := s.buildPanel(site, v, def.Tabs[0].Dim, panelLimit)
		if err != nil {
			s.fail(c.w, err)
			return
		}
		panels = append(panels, pv)
	}
	// The properties of the event that was asked for; otherwise those of the
	// most common event, fetched once the page is up so that the page itself
	// stays light.
	props, err := s.propsView(site, v, v.Event)
	if err != nil {
		s.fail(c.w, err)
		return
	}
	propsURL := ""
	if v.Event == "" {
		for i := range panels {
			if panels[i].CardID == "events" && len(panels[i].Rows) > 0 {
				panels[i].Rows[0].PropsOpen = true
				propsURL = panels[i].Rows[0].PropsURL
			}
		}
	}

	var periods []periodLink
	for _, o := range periodOptions {
		w := v
		w.P = period{Key: o.Key}
		periods = append(periods, periodLink{o.Label, base + "?" + w.query(change{}), o.Key == p.Key})
	}
	// Custom range opens with the dates now on show, ready to be changed.
	custom := v
	custom.P.Key = "custom"
	periods = append(periods, periodLink{"Custom range", base + "?" + custom.query(change{}), p.Key == "custom"})

	data["View"] = v
	data["Periods"] = periods
	data["Range"] = rangeText(p, now)
	data["From"] = p.Start.Format(dateLayout)
	data["To"] = p.lastDay().Format(dateLayout)
	data["Chips"] = chips(site, v)
	data["ClearURL"] = base + "?" + v.query(change{NoFilters: true})
	data["Tiles"] = tiles(site, v, cur, prev)
	data["Active"] = rt.Active
	data["Minutes"] = minutes
	data["Note"] = compareNote(site, p, now)
	data["Chart"] = buildChart(p, v.Measure, now, series, prevSeries)
	data["Panels"] = panels
	data["Props"] = props
	data["PropsURL"] = propsURL
	s.render(c.w, http.StatusOK, "site.html", data)
}

type periodLink struct {
	Label  string
	URL    string
	Active bool
}

// alone shows one panel on a page of its own, for when its address is opened
// directly rather than fetched into the overview.
func (s *Server) alone(c *ctx, site *store.Site, v view, title, id, label, tmpl string, inside any) {
	head, err := s.head(c, nav(site, "overview", canSetup(c)), "")
	if err != nil {
		s.fail(c.w, err)
		return
	}
	var buf bytes.Buffer
	if err := s.tmpl.ExecuteTemplate(&buf, tmpl, inside); err != nil {
		s.fail(c.w, err)
		return
	}
	s.render(c.w, http.StatusOK, "alone.html", map[string]any{
		"Base": s.base(c, site.Name+" · "+title), "Site": site, "Nav": head,
		"Range": rangeText(v.P, s.Now()), "ID": id, "Label": label, "Inside": template.HTML(buf.String()),
		"Back": "/sites/" + itoa(site.ID) + "?" + v.query(change{}),
	})
}

func (s *Server) panel(c *ctx) {
	site := s.siteFor(c)
	if site == nil {
		return
	}
	q := c.r.URL.Query()
	dim := q.Get("dim")
	if dim != "entry" && !store.ValidDimension(dim) {
		http.Error(c.w, "unknown dimension", http.StatusBadRequest)
		return
	}
	limit := panelLimit
	if q.Get("all") == "1" {
		limit = 200
	}
	v := parseView(q, site.Location(), s.Now())
	pv, err := s.buildPanel(site, v, dim, limit)
	if err != nil {
		s.fail(c.w, err)
		return
	}
	if partial(c.r) {
		s.render(c.w, http.StatusOK, "panel", pv)
		return
	}
	s.alone(c, site, v, pv.Title, "p-"+pv.CardID, pv.Title, "panel", pv)
}

func (s *Server) eventProps(c *ctx) {
	site := s.siteFor(c)
	if site == nil {
		return
	}
	q := c.r.URL.Query()
	name := q.Get("name")
	if len(name) > 200 {
		name = name[:200]
	}
	v := parseView(q, site.Location(), s.Now())
	props, err := s.propsView(site, v, name)
	if err != nil {
		s.fail(c.w, err)
		return
	}
	if partial(c.r) {
		s.render(c.w, http.StatusOK, "props", props)
		return
	}
	v.Event = name
	s.alone(c, site, v, "Event properties", "p-props", "Event properties", "props", props)
}

func (s *Server) realtime(c *ctx) {
	site := s.siteFor(c)
	if site == nil {
		return
	}
	data, err := s.realtimeView(site)
	if err != nil {
		s.fail(c.w, err)
		return
	}
	head, err := s.head(c, nav(site, "realtime", canSetup(c)), "")
	if err != nil {
		s.fail(c.w, err)
		return
	}
	data["Base"] = s.base(c, site.Name+" · Realtime")
	data["Nav"] = head
	s.render(c.w, http.StatusOK, "realtime.html", data)
}

func (s *Server) realtimeData(c *ctx) {
	site := s.siteFor(c)
	if site == nil {
		return
	}
	data, err := s.realtimeView(site)
	if err != nil {
		s.fail(c.w, err)
		return
	}
	// Each part replaces the part of the page with the same id.
	data["OOB"] = true
	s.render(c.w, http.StatusOK, "realtime-data", data)
}

func (s *Server) setup(c *ctx) {
	site := s.siteFor(c)
	if site == nil {
		return
	}
	head, err := s.head(c, nav(site, "setup", canSetup(c)), "")
	if err != nil {
		s.fail(c.w, err)
		return
	}
	public, assumed := s.publicURL()
	saltLabels := map[string]string{"day": "One day at a time", "week": "One week at a time", "month": "One month at a time"}
	saltLabel := saltLabels[site.SaltInterval]
	if saltLabel == "" {
		saltLabel = strings.TrimSuffix(site.SaltInterval, "d") + " days at a time"
	}
	s.render(c.w, http.StatusOK, "setup.html", map[string]any{
		"Base": s.base(c, site.Name+" · Setup"), "Site": site, "Nav": head,
		"Snippet": snippet(public, site), "PublicURL": public, "HasPublicURL": !assumed, "SaltLabel": saltLabel,
	})
}
