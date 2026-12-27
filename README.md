# goodwill

Lightweight, privacy-friendly web analytics that you host yourself.

goodwill is a single program with a built-in database. It has no other services to run, uses about 30 MB of memory when idle, and is meant for people who run a handful of sites or apps on a small server.

- **One binary, one file of data.** The server, dashboard and SQLite database are one program. Backing up is copying a file.
- **Works with the Umami tracker.** goodwill serves the [Umami](https://umami.is) tracking script and accepts its event format, so `data-umami-event` attributes, `umami.track()` and the Umami client libraries work unchanged.
- **Private by design.** No cookies. Visitor addresses and user agents are never stored; visitors are counted with a salted hash, and the salt is replaced every day and thrown away.
- **Custom events with typed properties.** Numbers stay numbers, so they can be totalled and averaged.
- **You choose what is collected.** Referrer, browser, screen size, language, location detail and more can be switched off for each site.
- **Each site for its own team.** A person sees only the sites they were given, as a viewer of its figures or a manager of its setup.
- **A dashboard that stays private.** It listens on its own address, separate from the public endpoint, so it can be kept on a private network.

## Two editions

goodwill comes in two editions that live side by side in this repository. They accept the same requests, keep events in the same tables, count the same numbers on their dashboards, and are held to the same [shared test cases](spec/).

| | [Go edition](go/) | [TypeScript edition](ts/) |
|---|---|---|
| Runs on | Your own server, as one binary | Cloudflare Workers with D1, or your own server with Node.js |
| Suits | A small server you already run | Not running a server at all; or signing in through a central service |
| Managing sites and keys | Command line | Settings page |
| Location | Built-in country database | What Cloudflare (or your proxy) already knows; a database only on your own server, if you supply one |
| Network operator, timezone and connection details | Kept when a trusted sender provides them | Kept when the host or a trusted sender provides them |
| Who may see which site | Set from the command line | Set on the People page |
| Install | [go/docs/install.md](go/docs/install.md) | [ts/docs/install.md](ts/docs/install.md) |

The rest of this page describes the Go edition unless it says otherwise.

## Status

This is version 0.1: the core is in place and tested, and more is planned.

| In 0.1 | Planned |
|---|---|
| Page views, visitors, visits, bounce rate, visit duration | Goals and funnels |
| Pages, entry pages, referrers, channels, UTM campaigns | Page speed reports |
| Countries, regions, cities, timezones, browsers, operating systems, devices, screens, languages | Tracking without JavaScript |
| Custom events, with a breakdown of their properties | Reading web server logs |
| Filtering by any of the above, comparison with the previous period | Data retention and long-term roll-ups |
| Realtime view | CSV export and a read API |
| Server-side events with an ingest key | A settings page (settings are on the command line for now) |
| Network operator, HTTP and TLS version, when a trusted sender passes them on | |
| Per-site access: administrators, managers and viewers | |
| A dashboard in light or dark | |

## Quick start

You need Go 1.26 or later.

```sh
git clone https://github.com/jason-chao/goodwill.git
cd goodwill/go
make build            # downloads a country database and builds ./goodwill

./goodwill user add admin
./goodwill site add --name "My site" --domains example.com --timezone Europe/London
./goodwill serve
```

`site add` prints the snippet to put on your pages:

```html
<script defer src="https://stats.example.com/script.js" data-website-id="YOUR-WEBSITE-ID"></script>
```

By default the public endpoint listens on `127.0.0.1:8080` and the dashboard on `127.0.0.1:8081`. [go/docs/install.md](go/docs/install.md) covers putting it behind a reverse proxy, and running it as a service or in a container.

## Documentation

- [Installing and running the Go edition](go/docs/install.md), and its [configuration](go/docs/configuration.md)
- [Installing and running the TypeScript edition](ts/docs/install.md)
- [Tracking pages and events](docs/tracking.md)
- [What is stored, and what is not](docs/privacy.md)

## Development

The Go edition lives in [`go/`](go/). Run these there:

```sh
make test     # run the tests
make check    # formatting, vet, staticcheck and tests with the race detector
```

The TypeScript edition lives in [`ts/`](ts/). Run these there:

```sh
npm test              # run the tests
npm run typecheck     # check the types
npm run check:bundle  # build the Cloudflare version and check nothing server-only is in it
```

Behaviour both editions share is written as data in [`spec/`](spec/), and each edition's tests read it. A change to shared behaviour starts there.

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

MIT. See [LICENSE](LICENSE), and [NOTICE](NOTICE) for the third-party work goodwill includes.
