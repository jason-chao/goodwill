# Installing and running (TypeScript edition)

This edition runs in two places from the same code:

- **On Cloudflare Workers**, with the data in a D1 database. There is no server to look after.
- **On your own server**, with Node.js and one SQLite file.

It receives events and counts the same numbers on its dashboard as the [Go edition](../../go/docs/install.md). The differences are listed [at the end](#differences-from-the-go-edition).

## On Cloudflare

You need a Cloudflare account, Node.js 20 or later, and the address you want to use (for example `stats.example.com`) on a domain in that account.

```sh
git clone https://github.com/jason-chao/goodwill.git
cd goodwill/ts
npm install
npx wrangler login

npx wrangler d1 create goodwill              # prints a database id
cp wrangler.example.jsonc wrangler.jsonc     # put the id in, and your address in PUBLIC_URL
npx wrangler d1 execute goodwill --remote --file schema.sql

npx wrangler secret put SECRET               # any long random text
npx wrangler secret put ADMIN_SECRET         # a long password of your choosing, for the first sign-in
npx wrangler deploy
```

Give the Worker your address under **Settings → Domains & Routes** in the Cloudflare dashboard, or with a `routes` entry in `wrangler.jsonc`.

Then open the address, sign in as `admin` with the `ADMIN_SECRET` you chose, and go to **Settings** to add a site. Once another way of signing in works (below), remove the emergency secret with `npx wrangler secret delete ADMIN_SECRET`.

### Upgrading on Cloudflare

`schema.sql` can be run again at any time, and makes whatever tables are missing. It cannot add a column to a table that already exists; the files in [`migrations/`](../migrations/) do that. So an upgrade is:

```sh
git pull
npx wrangler d1 execute goodwill --remote --file schema.sql
npx wrangler d1 execute goodwill --remote --file migrations/0002-visitor-network.sql   # once: see below
npx wrangler deploy
```

**Change the database before you deploy.** The version already running takes no notice of new columns, while the new version is written for them.

| File | Run it when upgrading from | What it adds |
|---|---|---|
| `migrations/0002-visitor-network.sql` | 0.2.0 or earlier | Six columns on `events` for the visitor's [network and connection](../../docs/privacy.md#network-and-connection-details) |

> **Upgrading to the version with per-site access: everyone who was signed in before starts with no access.** They stay signed in, and see "no sites yet", until there is an administrator who gives them their sites. Decide who that is before you upgrade: either keep the emergency secret set and use it to make someone an administrator, or set `FIRST_ADMIN` to `on` and be the first to open the dashboard afterwards. See [Who may see what](#who-may-see-what). The three tables this needs are new ones, which `schema.sql` makes: no file from `migrations/` is involved.

Each file is run once. Running one a second time fails with "duplicate column name" and changes nothing, so if you are not sure whether it has been run, run it. A new installation needs none of them. If the new version is deployed first by mistake, it goes on storing events without the six new values, says so in its log, and its dashboard shows an error until the file has been run.

### Location on Cloudflare

Cloudflare already tells the Worker which country, region and city each request comes from, so this edition **carries no location database on Cloudflare and looks nothing up**. Each site's location setting decides how much of what Cloudflare says is kept. A new site starts at "city"; choose less on its "Setup and settings" page. A site made before that became the starting point keeps what it had.

Cloudflare also says which timezone and network operator a request comes from, which HTTP and TLS version it used, and which data centre took it. These are stored with every event from a browser that reaches goodwill directly, and **there is no setting that switches them off**: see [Network and connection details](../../docs/privacy.md#network-and-connection-details).

When one of your own servers [passes a visitor's event on](../../docs/tracking.md#events-from-your-server), goodwill sees your server's connection, not the visitor's. The server must pass the location on too, as described in [Passing on where the visitor is](../../docs/tracking.md#passing-on-where-the-visitor-is); otherwise the event is stored without one. The same goes for the [network and connection](../../docs/tracking.md#passing-on-the-visitors-network-and-connection): for such an event goodwill keeps only what the server passes on.

### The salt and Cloudflare's database history

Visitors are counted with a salt that is overwritten every day ([how](../../docs/privacy.md#how-visitors-are-counted)). D1 keeps a history of every database for 30 days (7 on the free plan) so that it can be restored to an earlier moment, and this cannot be switched off. An overwritten salt is therefore **recoverable by the account's owner for up to 30 days**, not gone at once as it is on your own server. Addresses and user agents are still never stored, so a recovered salt identifies nobody by itself; it would only let someone who also holds a visitor's address and exact user agent check whether they visited on that day.

## On your own server

You need Node.js 20 or later.

```sh
git clone https://github.com/jason-chao/goodwill.git
cd goodwill/ts
npm install
GOODWILL_ADMIN_SECRET='a long password' GOODWILL_PUBLIC_URL=https://stats.example.com npm start
```

It listens on `127.0.0.1:8080` and keeps its data in `./data`. Put a reverse proxy with HTTPS in front of it, and tell goodwill to believe the proxy:

```sh
GOODWILL_TRUSTED_PROXIES=127.0.0.1
GOODWILL_CLIENT_IP_HEADER=X-Forwarded-For
```

Unlike the Go edition, there is **one listener** for both the public endpoints and the dashboard. To keep the dashboard off the public internet, have the proxy pass only `/script.js` and `/api/send` (and `/api/batch`, if your servers send events) from outside.

### Settings

All settings are environment variables.

| Variable | Default | Meaning |
|---|---|---|
| `GOODWILL_LISTEN` | `127.0.0.1:8080` | Address and port to listen on |
| `GOODWILL_DATA_DIR` | `./data` | Where the database is kept |
| `GOODWILL_PUBLIC_URL` | | The address people use, e.g. `https://stats.example.com` |
| `GOODWILL_TRUSTED_PROXIES` | | Addresses or ranges of your reverse proxies, separated by commas |
| `GOODWILL_CLIENT_IP_HEADER` | `X-Forwarded-For` | Header a trusted proxy puts the visitor's address in |
| `GOODWILL_EVENTS_PER_MINUTE` | `600` | Events accepted from one address in a minute; `0` for no limit |
| `GOODWILL_MAX_BODY_BYTES` | `65536` | Largest single event request |
| `GOODWILL_ADMIN_SECRET` | | Emergency access: sign in as `admin` with this as the password |
| `GOODWILL_ACCOUNTS` | `on` | `off` to do without accounts kept here (below) |
| `GOODWILL_FIRST_ADMIN` | `off` | `on`: while nobody is an administrator, the next person to sign in becomes one (below) |
| `GOODWILL_SECURE_COOKIES` | `on` when the public URL is HTTPS | Send the sign-in cookie over HTTPS only |
| `GOODWILL_OIDC_ISSUER`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_NAME` | | A sign-in service (below) |
| `GOODWILL_COUNTRY_HEADER`, `_REGION_HEADER`, `_CITY_HEADER` | | Headers in which a trusted proxy says where the visitor is |
| `GOODWILL_TIMEZONE_HEADER`, `_ASN_HEADER`, `_NETWORK_HEADER`, `_PROTOCOL_HEADER`, `_TLS_HEADER`, `_COLO_HEADER` | | Headers in which a trusted proxy gives the visitor's timezone, the number and name of their network operator, the HTTP and TLS version, and its data centre. Each is optional and independent |
| `GOODWILL_GEO_PATH` | | A location database in MaxMind's `.mmdb` format |
| `GOODWILL_GEO_ATTRIBUTION`, `GOODWILL_GEO_ATTRIBUTION_URL` | | Credit shown beside location data from that database |

### Location on your own server

For each event, goodwill uses the first of these that applies:

1. what a trusted sender supplied with the event;
2. what a trusted proxy says in the headers named above, for an event from whoever is connected;
3. a look-up of the address in the database at `GOODWILL_GEO_PATH`, if you set one.

With none of them, events are stored without a location. The database file is not included: download one whose licence suits you, and set the attribution it asks for. A new site keeps the city where one is known; choose less on its "Setup and settings" page.

The visitor's network and connection are never looked up. They are stored when a trusted sender supplies them, or, for an event from whoever is connected, when a trusted proxy gives them in the headers named above. Values are checked [as a sender's are](../../docs/tracking.md#passing-on-the-visitors-network-and-connection), and one that does not fit is left out. There is no setting that switches them off other than not naming the headers: see [Network and connection details](../../docs/privacy.md#network-and-connection-details).

### Upgrading on your own server

Stop the program, replace the files, and start it. At every start it applies `schema.sql` and adds any column the database lacks, so there is nothing to run by hand; it says in its log what it added.

The same warning applies as on Cloudflare: after upgrading to the version with per-site access, **everyone who was signed in before has no access until an administrator exists and gives them some**. See [Who may see what](#who-may-see-what).

### Backups

```sh
npm start -- backup /path/to/copy.db
```

writes a complete copy while the server runs. The copy **leaves out the salts**, along with open visits and dashboard sessions, so it is safe to keep elsewhere. To restore, stop the server, put the copy at `data/goodwill.db`, delete any `goodwill.db-wal` and `goodwill.db-shm` beside it, and start again.

## Signing in

Signing in says who someone is. What they may then see is a separate matter, [described below](#who-may-see-what). There are three ways in:

- **A sign-in service** that speaks OpenID Connect, which then decides who may enter. Register goodwill with it as a confidential client using the authorization code flow with PKCE, with the redirect address `<your address>/api/signin/callback`. If the service supports back-channel logout, give it `<your address>/api/signin/logout`, and goodwill ends a person's sessions the moment the service says so. Then set the issuer, client id, client secret, and the name people know the service by. If the service puts a `session_expiry` claim (Unix seconds) in the ID token, the session ends then at the latest.
- **Accounts kept here**, with a username and password, added on the Settings page. Where a sign-in service is the only way in that you want, switch them off with `GOODWILL_ACCOUNTS=off` (on Cloudflare, `"ACCOUNTS": "off"` among the `vars`): the Settings page then offers no accounts, and no username and password is accepted except the emergency secret while that is set.
- **The emergency secret.** While it is set, `admin` can sign in with it. It is for the first sign-in and for when the other ways are unavailable. Its sessions last an hour, and end when the secret is removed.

A session ends after an hour without use: after 24 hours at most with a sign-in service, 12 with a password.

## Who may see what

Everyone who signs in through the service or with an account is recorded as a person, and appears on **Settings → People** from then on. A person is one of these:

| | Sees | May change |
|---|---|---|
| **Administrator** | Every site, the Settings pages, the list of people | Everything: sites, settings, accounts, who has what |
| **Manager** of a site | That site's figures and its "Setup and settings" page, with the tracking code and website id | That site's settings and ingest key. Not who has access |
| **Viewer** of a site | That site's figures: overview, breakdowns, event properties, realtime | Nothing. The tracking code, website id and ingest key are never shown |
| Given nothing | "No sites yet. Ask an administrator for access." | Nothing |

Someone can be a manager of one site, a viewer of another, and have nothing to do with a third. A site that is not theirs does not exist as far as they can tell: its address gives the same "not found" page as an address that was never used.

An administrator gives and takes away from a person's page (**Settings → People**, then the name) or from the "people" section at the top of a site's "Setup and settings" page. A change applies to the very next thing that person does; they need not sign in again. Every change is listed, with who made it and when, under "changes" on the People page. Removing a person takes away everything they were given and signs them out; they can sign in again, and start with nothing. Removing an account does the same.

A new account, and a person who signs in through the service for the first time, starts with nothing.

### The first administrator

Nobody is an administrator until someone is made one. There are two ways to make the first:

- **With the emergency secret.** Whoever signs in as `admin` with the emergency secret is always an administrator. They are not a person: they are on no list, and cannot be given or denied anything. Ask the person who is to be the administrator to sign in once, so that they appear under People; sign in with the emergency secret, open their page, choose "yes" beside "administrator" and save; then remove the secret.
- **With `FIRST_ADMIN`** (`GOODWILL_FIRST_ADMIN=on` on your own server; `"FIRST_ADMIN": "on"` among the `vars` on Cloudflare). While nobody is an administrator, the next person to sign in becomes one, as does the next person already signed in to open a page. Only one person can: if two arrive together, one of them becomes the administrator and the other does not. It is written in the list of changes as "administrator (first to sign in)". Once there is an administrator the setting does nothing, and it is tidier to remove it. Use it only where you control who can sign in: on an installation open to a whole organisation's sign-in service, the first to arrive may not be who you meant.

The last administrator cannot be removed, or stop being one, until someone else has been made an administrator. The emergency secret does not count as one for this.

### If there is no administrator

It can only happen on an installation that has not had one yet, or whose database was changed by hand. Either set the emergency secret, sign in as `admin`, make someone an administrator and remove the secret again; or set `FIRST_ADMIN` to `on` and sign in.

## Differences from the Go edition

| | Go edition | This edition |
|---|---|---|
| Runs on | Your own server, as one binary | Cloudflare Workers, or your own server with Node.js |
| Managing sites, keys and accounts | Command line | The Settings page, and each site's "Setup and settings" page |
| Who may see what | Everyone who can sign in sees every site | Per site: viewers, managers, and administrators of the installation |
| Dashboard design | The earlier one, with a chart drawn by script | A newer one, with a chart that needs no script; the Go edition will follow |
| Signing in | Username and password | Sign-in service, username and password, emergency secret |
| Dashboard address | Its own listener | The same address as the public endpoints |
| Location | Built-in country database | Cloudflare's own knowledge, a proxy's headers, or a database you supply; never a database on Cloudflare |
| Network operator, timezone and connection details | Not kept | Kept with each event when the host or a trusted sender provides them |
| Location kept by a new site | Country | City |
| Password storage | Argon2id | PBKDF2-SHA256 with 100,000 rounds, the most a Worker may do: choose long passwords |
| Open visits | In memory | In the database, so that any copy of the program can continue them |
| Crawler list | `zgo.at/isbot` | The `isbot` package: the two lists differ slightly at the edges |
| Overwritten salts | Gone at once | Gone at once on your own server; recoverable for up to 30 days in D1's history |

### Long periods

So that a long period need not read every event, each finished day is counted once and stored, a few minutes after it ends. This is exact for sites whose salt is replaced daily, because no visitor or visit then spans two days. Sites with a longer salt interval, and views with a filter, read the events themselves and are slower over long periods. If you change a site from a longer interval to `day`, long periods that reach back before the change can count a returning visitor once per day.

Both editions accept the same requests, store events in the same tables, and are checked against the same [shared test cases](../../spec/).
