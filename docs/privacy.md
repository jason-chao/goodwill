# What is stored, and what is not

This page describes what goodwill does with the data it receives. It is a description of the software, not legal advice: whether you need to tell your visitors or ask for their consent depends on where you and they are, and on what else your site does.

## Never stored

- **IP addresses.** An address is used while a request is being handled, to look up a country and to compute a visitor hash, and is then discarded. It is not written to the database or to goodwill's log.
- **User agent strings.** Reduced to a browser name, an operating system name and a device type; the string itself is discarded.
- **Cookies or anything else on the visitor's device.** goodwill sets none and reads none.
- **Exact screen sizes.** Reduced to one of six width classes.
- **Query strings.** Dropped, apart from UTM campaign parameters and any keys you explicitly choose to keep, because they often carry tokens, search terms and email addresses.

One rate limiter holds addresses in memory, for at most a minute, to count requests. It is never written out.

A test, `TestNoRawIdentifiersOnDisk`, sends traffic and then reads the database files back byte by byte to check that no address or user agent string is in them.

## Stored with each event

| | Example | Can be switched off |
|---|---|---|
| Time | | |
| Page host, path and title | `example.com`, `/pricing`, `Pricing` | |
| Event name and properties, for custom events | `signup`, `{"plan": "pro"}` | properties: yes |
| Referring site and page | `news.example.org`, `/item` | yes |
| Channel | `search` | follows referrer |
| UTM campaign parameters | `newsletter` | yes |
| Browser, operating system, device type | `Firefox`, `Linux`, `desktop` | yes |
| Screen width class | `lg` | yes |
| Browser language | `en-GB` | yes |
| Country, and region and city if you ask for them | `GB` | yes |
| Timezone | `Europe/London` | no: see [below](#network-and-connection-details) |
| Network operator's name and number | `Example Broadband Ltd`, `64496` | no |
| HTTP and TLS version of the connection | `HTTP/3`, `TLSv1.3` | no |
| Data centre of the host that took the request | `LHR` | no |
| A visitor hash and a visit ID | 8 bytes each | |
| The ID from `identify()` | `user-123` | **off unless you turn it on** |

The switches are per site: see [Configuration](../go/docs/configuration.md#site-settings).

### Network and connection details

goodwill also keeps, with each event, the visitor's timezone, the name and number of the network operator their connection comes through, the HTTP and TLS version, and which of the host's data centres took the request. It keeps them **whenever a [trusted sender](tracking.md#passing-on-the-visitors-network-and-connection) provides them, and in the TypeScript edition also whenever the host does. There is no switch for them**, for a site or for the installation, and the site's location setting does not apply to them.

Be clear about what that adds:

- **A network operator's name narrows things down.** For most visitors it is a large broadband or mobile company shared with millions. Together with a city, a browser and a screen class, though, it can single out one visitor on a quiet site.
- **A small organisation's own network names that organisation.** A company, university or public body that runs its own network appears under its own name, so a visit from it is known to be from someone there.
- The timezone usually says no more than the country or region already does. The HTTP and TLS versions describe software, and the data centre describes the host, roughly where the visitor's traffic entered it.

If you do not want them stored, the way is not to provide them:

- **From your own server or relay**, leave the six fields out of what it sends. Nothing is taken from the host for an event sent on behalf of a visitor. In the Go edition this is the only way they arrive: it reads none of them from a request itself.
- **The TypeScript edition on Cloudflare**: for visitors whose browsers reach goodwill directly, these values come with every request and are always stored. The only way to avoid that is to run goodwill on your own server instead, without setting the headers that carry them.
- **The TypeScript edition on your own server**: they are read only from the headers you name in the [settings](../ts/docs/install.md#settings). Name none, and nothing is stored.

As with addresses, none of this is used for counting: the visitor hash is computed from the address and user agent only.

## How visitors are counted

To count visitors without cookies, goodwill computes a hash for each event:

    HMAC-SHA256(salt, site, address, user agent), cut to 8 bytes

Two events with the same hash are treated as the same visitor. What makes this private is the **salt**:

- It is 32 random bytes, generated on the server, different for every site.
- It is **replaced at the end of each interval**: every day at midnight in the site's timezone, by default.
- The old salt is **overwritten, not archived.** Once it is gone, nobody, including you, can recompute an old hash from an address, or tell whether a hash from Tuesday and one from Wednesday are the same person.
- It is **left out of backups** made with `goodwill backup`.

One exception: the TypeScript edition **on Cloudflare** keeps its data in D1, which holds a history of the database for up to 30 days that cannot be switched off. There, an overwritten salt can be recovered by the account's owner for that long. [The installation notes](../ts/docs/install.md#the-salt-and-cloudflares-database-history) say what that does and does not allow.

Within one interval the hash is a pseudonym: stable, and in principle someone holding both the database and the current salt could test a guessed address against it. After the interval ends, that is no longer possible.

### Choosing the interval

`goodwill site set ID --salt-interval day|week|month|<n>d`

| Interval | You can count | Trade-off |
|---|---|---|
| `day` (default) | Unique visitors per day | A visitor who returns on another day is counted again. Totals over longer periods are the sum of daily visitors |
| `week`, `month`, `<n>d` | Unique visitors across that many days | Hashes stay linkable for longer |

The dashboard says which applies whenever the period you are looking at is longer than the interval.

A change takes effect when the current interval ends. `<n>d` intervals are counted in whole days from 1 January 1970, so their boundaries do not depend on when you set them.

### Masked addresses

`goodwill site set ID --ip-mode masked` hashes only the first three-quarters of an IPv4 address (or the first 48 bits of IPv6) and leaves the user agent out. Everyone on the same network then counts as one visitor. This undercounts, and makes the hash say even less about any one person.

### Visits

A visit is a run of events from one visitor with no gap longer than 30 minutes. Open visits are kept in memory, keyed by visitor hash. On shutdown they are saved to the database, as hashes and visit IDs only, so that a restart does not split them.

## The people who use the dashboard

The TypeScript edition keeps a list of the people who have signed in to its dashboard, so that each can be given the sites they may see. For each person it holds:

| | Example |
|---|---|
| Their name, as the sign-in service or their account gives it | `Sam Carter` |
| How the way they signed in identifies them: the sign-in service's identifier for them, or the number of their account here | `service:4f2a…`, `password:3` |
| When they first signed in, and when they were last seen (noted at most once an hour) | |
| Whether they are an administrator, and which sites they were given, at which level | `manager` of `Docs` |

It also keeps a log of every change to who may see what: when, who made it, about whom, and what changed. Names are written into the log as text, so the log still reads after a person has been removed; it is not emptied by the program.

To remove a person, an administrator opens **Settings → People**, the person's name, and "Remove". That deletes their row, everything they were given and their sessions. The lines of the log that name them stay; to remove those as well, delete them from the `access_log` table in the database. None of this has anything to do with the visitors of your sites, about whom nothing of the kind is kept.

The Go edition keeps only its accounts: a username, a password hash, whether the account is an administrator, and which sites it was given at which level. It keeps no log of changes to these; they are made from the command line, by whoever can run commands on the server. `goodwill user remove` deletes an account with its sessions and everything it was given.

## Things goodwill cannot do for you

- **Your reverse proxy sees every address.** If it keeps access logs, turn them off for the analytics site or strip the addresses.
- **Page paths and titles are stored as sent.** If your URLs contain names, email addresses or tokens in the *path*, those will be stored. Query strings are dropped, but paths are not rewritten.
- **Event properties are stored as sent.** Do not put personal data in them.
- **`identify()` is not anonymous.** Turning it on links events to the ID you pass.

## Outbound connections

The server makes none. It does not check for updates and has no telemetry. The only download is at build time, when `make build` fetches the country database.
