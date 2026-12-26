package enrich

import (
	"regexp"
	"strings"
)

// Location is where a visitor is, as far as it is known. Fields are empty
// when unknown.
type Location struct {
	Country string // ISO 3166-1 alpha-2
	Region  string // ISO 3166-2, e.g. "GB-ENG"
	City    string
}

var (
	countryCode = regexp.MustCompile(`^[A-Z]{2}$`)
	regionShort = regexp.MustCompile(`^[A-Z0-9]{1,3}$`)
	regionFull  = regexp.MustCompile(`^[A-Z]{2}-[A-Z0-9]{1,3}$`)
)

// SuppliedLocation cleans up a location passed on by a trusted sender, which
// usually has it from the network the visitor arrived through. It reports
// false when there is no usable country: a region or city without one says
// too little to keep. The cases are in spec/location.json, shared with the
// other editions.
func SuppliedLocation(country, region, city string) (Location, bool) {
	c := strings.ToUpper(strings.TrimSpace(country))
	// XX is a common marker for "unknown"; markers for anonymising networks
	// (T1) are not two letters and fail the pattern.
	if !countryCode.MatchString(c) || c == "XX" {
		return Location{}, false
	}
	loc := Location{Country: c}

	switch r := strings.ToUpper(strings.TrimSpace(region)); {
	case regionShort.MatchString(r):
		loc.Region = c + "-" + r
	case regionFull.MatchString(r) && strings.HasPrefix(r, c+"-"):
		loc.Region = r
	}

	city = strings.Join(strings.FieldsFunc(city, func(r rune) bool { return r < 0x20 || r == 0x7f }), " ")
	city = Truncate(strings.TrimSpace(city), 100)
	if city != "" && !strings.ContainsRune("=+-@", rune(city[0])) {
		loc.City = city
	}
	return loc, true
}
