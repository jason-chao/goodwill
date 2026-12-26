# Contributing

Bug reports and pull requests are welcome.

## Working on the code

The Go code, its Makefile and its scripts are in `go/`. Run these there:

```sh
make test     # run the tests
make check    # everything CI runs
make build    # build ./goodwill with the country database
```

The layout, inside `go/`:

| Path | Contents |
|---|---|
| `cmd/goodwill` | The command line |
| `internal/ingest` | The public endpoints that receive events |
| `internal/identity` | Salts, visitor hashes and visits |
| `internal/enrich` | Turning a request into the descriptors that are stored |
| `internal/store` | The database: schema, writes and queries |
| `internal/dashboard`, `web/` | The dashboard and its templates and static files |
| `tracker/` | The tracking script, built from a pinned Umami release |

The TypeScript edition is in `ts/`. Run `npm test`, `npm run typecheck` and `npm run check:bundle` there. Its layout:

| Path | Contents |
|---|---|
| `src/core` | Receiving events, salts and visits, sites, signing in, and the small interfaces everything is written against |
| `src/dashboard` | The dashboard's queries and pages, and the settings pages |
| `src/worker.ts`, `src/node.ts` | The two hosts: Cloudflare Workers with D1, and a server with a SQLite file. Only these know which one it is |
| `schema.sql` | The whole database, safe to run again |
| `public/` | The tracker, a copy of the Go edition's, which CI compares; and the dashboard's stylesheet and script, which are this edition's own until the Go edition follows its design |

## Two editions, one behaviour

What both editions must do alike is written as data in `spec/`, and each edition's tests read it. To change shared behaviour, change the case there first, then make both editions pass. A feature added to one edition should be added to the other, unless it only makes sense on one host; say which in the pull request.

## Ground rules

- **Raw addresses and user agents never reach the disk or the log.** `TestNoRawIdentifiersOnDisk` (and “what reaches the disk” in `ts/test/ingest.test.ts`) checks the database files; keep it passing, and extend it when you add a new way for data to arrive.
- **Tests come with the change.** Numbers shown on the dashboard are checked against a small dataset counted by hand in `internal/store/query_test.go`.
- **Keep it small.** A new dependency or a new background process needs a good reason.
- **Nothing server-only in the Cloudflare build.** Above all no location database or reader: Cloudflare already says where a visitor is. `npm run check:bundle` enforces it.
- **Every page of a site goes through the access gate.** In the TypeScript edition, `ts/src/dashboard/gate.ts` decides from the address who may have a page, before any page is made; a page never looks a site up for itself. A new address under `/sites/:id` must be added to the grid in `ts/test/access.test.ts`, which fails until it is, and which says what each kind of person gets from it.
- **Keep examples generic.** Use `example.com` and the address ranges reserved for documentation (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`). Do not commit hostnames, addresses or settings from a real installation.

## The dashboard's design

The TypeScript edition's dashboard follows the Bauhaus and Metro tradition: flat blocks of colour on a grid, with type doing the work of boxes and lines. Whenever a page or a part of one is added or changed, it keeps to these rules, and the change is checked against them before it goes in.

- **Content before chrome.** The figures and the words people came for are the interface. No frame, icon, shadow or ornament that carries no information.
- **No unnecessary words.** A label that repeats what its contents already say is left out. A sentence of explanation is there only where someone would otherwise go wrong. Say a thing once.
- **Type and space make the order.** Size, weight and position show what matters and what belongs together, before any line or box is drawn.
- **Flat colour with a meaning.** Colour marks a thing: the measure chosen, a state, a warning. It is never decoration.
- **Words, not icons, for actions,** in the lower case the headings use.
- **Nothing lost to those who cannot see the layout.** A word taken off the screen because the layout says it stays as a name for screen readers.

The check, for each changed page: read every word on it and ask what would be lost without it; look at it in light and dark, and at 1280, 390 and 320 pixels wide, with no sideways scrolling; and use it with the keyboard alone. Say in the change what was checked.

## Updating the tracker

`tracker/script.js` is built, unmodified, from a tagged Umami release:

```sh
UMAMI_TAG=v3.4.0 ./scripts/build-tracker.sh
```

This rewrites `tracker/script.js` and `tracker/VERSION`. A test checks that the two agree. When moving to a new release, read its changes to the tracker and to the `/api/send` format, and update `internal/ingest` and its tests to match.
