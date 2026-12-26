package enrich

import (
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Network is what is known about a visitor's connection. Fields are empty,
// and ASN zero, when unknown.
type Network struct {
	TZ      string // IANA timezone name, e.g. "Europe/London"
	ASN     int64  // the network's number
	Network string // the network operator's name
	HTTP    string // e.g. "HTTP/2"
	TLS     string // e.g. "TLSv1.3"
	Colo    string // three-letter code of the data centre that took the request
}

var (
	tzName      = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$`)
	asnDigits   = regexp.MustCompile(`^[0-9]{1,10}$`)
	httpVersion = regexp.MustCompile(`^HTTP/[0-9](\.[0-9])?$`)
	tlsVersion  = regexp.MustCompile(`^TLSv1(\.[0-3])?$`)
	coloCode    = regexp.MustCompile(`^[A-Z]{3}$`)
)

// SuppliedNetwork cleans up what a trusted sender says about a visitor's
// connection. Each value is judged on its own: one that is missing, of the
// wrong type or malformed is left out and never spoils the others, and
// nothing passed in makes the event unusable. The cases are in
// spec/network.json, shared with the other editions.
func SuppliedNetwork(timezone, asn, network, protocol, tls, colo any) Network {
	var out Network
	text := func(v any) string {
		s, _ := v.(string)
		return s
	}

	// The name is kept as given without asking whether this system knows it:
	// the list of zones changes. Every real name starts with a letter; one
	// that starts with a sign would read as a formula in a spreadsheet.
	if tz := text(timezone); tzName.MatchString(tz) && !strings.Contains(tz, "..") {
		out.TZ = tz
	}

	switch n := asn.(type) {
	case float64:
		if n == math.Trunc(n) && n >= 1 && n <= 4294967295 {
			out.ASN = int64(n)
		}
	case json.Number:
		if v, err := strconv.ParseInt(n.String(), 10, 64); err == nil && v >= 1 && v <= 4294967295 {
			out.ASN = v
		}
	case string:
		if asnDigits.MatchString(n) {
			if v, err := strconv.ParseInt(n, 10, 64); err == nil && v >= 1 && v <= 4294967295 {
				out.ASN = v
			}
		}
	}

	// Control characters are taken out (those that are white space count as
	// white space), as is anything that is not valid text; any run of white
	// space becomes one space.
	name := strings.Map(func(r rune) rune {
		if r == utf8.RuneError || (r < 0x20 && !unicode.IsSpace(r)) || r == 0x7f {
			return -1
		}
		return r
	}, text(network))
	name = strings.TrimRightFunc(Truncate(strings.Join(strings.Fields(name), " "), 100), unicode.IsSpace)
	// A name that starts like a formula is dropped, so that an export opened
	// in a spreadsheet is safe.
	if name != "" && !strings.ContainsRune("=+-@", rune(name[0])) {
		out.Network = name
	}

	if v := text(protocol); httpVersion.MatchString(v) {
		out.HTTP = v
	}
	if v := text(tls); tlsVersion.MatchString(v) {
		out.TLS = v
	}
	if v := strings.ToUpper(text(colo)); coloCode.MatchString(v) {
		out.Colo = v
	}
	return out
}
