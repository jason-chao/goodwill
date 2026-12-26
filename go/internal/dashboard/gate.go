package dashboard

import (
	"strconv"
	"strings"

	"github.com/jason-chao/goodwill/go/internal/store"
)

// The gate every signed-in request passes before any page is made. It is the
// only place that decides whether a person may have what they asked for, and
// it decides from the address alone, so a page added later is covered
// without anyone remembering to protect it:
//
//	/                        anyone signed in (the page lists only their own sites)
//	/sites/<id> and below    the site must exist AND be theirs: as a viewer,
//	                         unless the address is under .../setup (a manager)
//	everything else          administrators only: any address not named here
//
// Whoever may not have a page gets the ordinary "not found" page, exactly as
// for a site or an address that does not exist, so that nothing is learnt
// about what there is.

// need is what an address asks of whoever requests it.
type need struct {
	// who is "anyone", "admin" or "site".
	who string
	// site is the site the address names, or 0 when it names none that
	// could exist.
	site int64
	// level is what the person must be to that site.
	level string
}

func needOf(path string) need {
	if path == "/" {
		return need{who: "anyone"}
	}
	rest, ok := strings.CutPrefix(path, "/sites/")
	if !ok {
		return need{who: "admin"}
	}
	id, rest, _ := strings.Cut(rest, "/")
	n := need{who: "site", level: store.LevelViewer}
	if siteNumber(id) {
		n.site, _ = strconv.ParseInt(id, 10, 64)
	}
	if rest == "setup" || strings.HasPrefix(rest, "setup/") {
		n.level = store.LevelManager
	}
	return n
}

// siteNumber reports whether s is written the one way a site's number is:
// digits only, no sign, no leading zero, short enough not to overflow.
func siteNumber(s string) bool {
	if len(s) == 0 || len(s) > 16 || s[0] == '0' {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// admit decides whether the session may have the address. On a yes it
// returns the sites the person may see, in the order they are listed, and
// for a site's page the site and what the person is to it.
func admit(sess *store.AuthSession, path string, all []*store.Site) (ok bool, mine []*store.Site, site *store.Site, level string) {
	if sess == nil {
		return false, nil, nil, ""
	}
	n := needOf(path)
	if n.who == "admin" {
		return sess.Admin, nil, nil, ""
	}
	// Only the sites this person may see leave here.
	for _, s := range all {
		if sess.Level(s.ID) != "" {
			mine = append(mine, s)
		}
	}
	if n.who == "anyone" {
		return true, mine, nil, ""
	}
	for _, s := range mine {
		if s.ID == n.site {
			site = s
		}
	}
	if site == nil {
		return false, nil, nil, ""
	}
	level = sess.Level(site.ID)
	if !store.AtLeast(level, n.level) {
		return false, nil, nil, ""
	}
	return true, mine, site, level
}
