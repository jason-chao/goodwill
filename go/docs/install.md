# Installing and running

## Build

You need Go 1.26 or later, `make` and `curl`.

```sh
git clone https://github.com/jason-chao/goodwill.git
cd goodwill/go
make build
```

This produces one static binary, `./goodwill`, with a country database built in. If you would rather supply your own location database, or none, use `make build-nogeo` (see [Location](configuration.md#location)).

## First run

```sh
./goodwill user add admin                     # asks for a password
./goodwill site add --name "My site" --domains example.com --timezone Europe/London
./goodwill serve
```

The database file (`goodwill.db` in the current directory, unless configured otherwise) is created on first use.

The first user added is an **administrator**, who sees every site. Users added after that see nothing until they are given a site: see [Who may see what](#who-may-see-what).

goodwill listens on two addresses:

| Listener | Default | Serves |
|---|---|---|
| Public | `127.0.0.1:8080` | The tracker script and the event endpoints. This is what your visitors' browsers talk to. |
| Admin | `127.0.0.1:8081` | The dashboard. |

They are separate so that the dashboard can be kept off the internet.

## Reverse proxy

Put the **public** listener behind a reverse proxy that provides HTTPS. Only four paths need to be exposed: `/script.js`, `/api/send`, `/api/batch` and `/api/heartbeat`. [examples/Caddyfile](../examples/Caddyfile) shows this with Caddy.

Two settings matter once a proxy is in front:

```toml
[server]
trusted_proxies = ["127.0.0.1"]             # the proxy's address
public_url = "https://stats.example.com"    # shown in the tracking snippet
```

Without `trusted_proxies`, every request appears to come from the proxy, and all your visitors are counted as one. goodwill warns about this at startup.

If the proxy is a CDN or a tunnel, it may put the visitor's address in a header of its own rather than `X-Forwarded-For`. Name that header in `client_ip_header`. Cloudflare, for example, uses `CF-Connecting-IP`:

```toml
[server]
trusted_proxies = ["127.0.0.1"]             # where the tunnel or proxy connects from
client_ip_header = "CF-Connecting-IP"
```

Only trust such a header when nothing but the proxy can reach the public listener; otherwise anyone can set it.

Your reverse proxy sees every visitor's address. If it writes access logs, those logs hold what goodwill is careful not to store. Turn them off for this site, or remove addresses from them.

## Reaching the dashboard

Keep the admin listener on loopback or on a private network address. Common arrangements:

- **SSH tunnel:** `ssh -L 8081:127.0.0.1:8081 your-server`, then open `http://127.0.0.1:8081`.
- **Private network:** set `admin_listen` to the server's address on a VPN or other private network, so that only devices on that network can connect.

The dashboard always asks for a username and password as well. If you serve it over HTTPS, set `secure_cookies = true`.

## Who may see what

| | Sees |
|---|---|
| Administrator | Every site, including ones added later |
| Manager of a site | That site's figures and its setup page, with the website ID and the tracking snippet |
| Viewer of a site | That site's figures |

Someone who has not been given a site is told it does not exist, exactly as for a site that really does not. Changes take effect on the person's next page; nobody has to sign in again.

```sh
./goodwill user list                          # every user, and the sites each may see
./goodwill site list                          # the number of each site
./goodwill user add sam                       # a new user, who sees nothing yet
./goodwill user grant sam 2 viewer            # sam may see the figures of site 2
./goodwill user grant sam 2 manager           # ... and now its setup page too
./goodwill user revoke sam 2                  # take site 2 away again
./goodwill user admin sam on                  # sam sees every site
./goodwill user admin sam off
./goodwill user remove sam                    # delete the account and end its sessions
```

There is always at least one administrator: the last one cannot be made an ordinary user or removed. Sites and their settings are changed with `goodwill site`, by whoever can run commands on the server; no level in the dashboard gives that.

## Running as a service

[examples/goodwill.service](../examples/goodwill.service) is a systemd unit with sandboxing and a memory ceiling. In outline:

```sh
sudo useradd --system --home /var/lib/goodwill --shell /usr/sbin/nologin goodwill
sudo install -d -o goodwill -g goodwill -m 0750 /var/lib/goodwill
sudo install -m 0755 goodwill /usr/local/bin/goodwill
sudo install -m 0640 -g goodwill examples/goodwill.example.toml /etc/goodwill.toml   # then edit it
sudo install -m 0644 examples/goodwill.service /etc/systemd/system/goodwill.service
sudo systemctl enable --now goodwill
```

Run the other commands as the same user and with the same configuration, so that they open the same database:

```sh
sudo -u goodwill goodwill site list -config /etc/goodwill.toml
```

Sites and settings can be changed while the server is running; it picks changes up within 15 seconds.

## Running in a container

The repository's `Dockerfile` builds an image that holds only the goodwill binary:

```sh
docker build -t goodwill .
```

[examples/docker-compose.yml](../examples/docker-compose.yml) runs it with the database in a volume and both listeners published on loopback only. Start it and run the other commands inside the container:

```sh
docker compose up -d
docker compose exec goodwill /goodwill user add admin
docker compose exec goodwill /goodwill site add --name "My site" --domains example.com
```

Things that differ from running the binary directly:

- **Settings** are given as `GOODWILL_*` environment variables (see [Configuration](configuration.md)), or by mounting a file and passing `-config`.
- **Trusted proxies.** With Docker's default bridge network, a reverse proxy on the host does not appear as `127.0.0.1` but as the bridge gateway. The example trusts `172.16.0.0/12` for that reason; narrow it to your network if you can.
- **The dashboard** is whatever you publish port 8081 on. Keep it on `127.0.0.1` or a private address.
- **Paths are the container's.** `goodwill backup /data/backups/today.db` writes into the data volume.
- **Health.** The image has no shell or curl; its health check runs `goodwill health`, which asks the server's own heartbeat endpoint.

## Backups

```sh
goodwill backup /path/to/backups/goodwill-$(date +%F).db
```

This writes a consistent copy while the server keeps running. Copy the result somewhere else. To restore, stop the server, delete `goodwill.db-wal` and `goodwill.db-shm` if they are there, put the copy in place of the database file, and start it again.

The copy leaves out the [salts](../../docs/privacy.md#how-visitors-are-counted), so that keeping backups does not keep old visitor hashes linkable. A restored server makes new ones, which means that visitors already seen in the current interval are counted once more. Copying `goodwill.db` yourself, or taking a snapshot of the whole disk, does include the current salts.

## Upgrading

Replace the binary and restart. Any database changes are applied automatically at startup. Take a backup first.

Upgrading from a version in which everyone saw every site: **every account that already exists becomes an administrator**, so nobody loses anything. Run `goodwill user list` afterwards, and use `goodwill user admin NAME off` and `goodwill user grant` for anyone who should see less.

## Memory and disk

On a test machine goodwill used about 30 MB of memory when idle and under 40 MB while receiving 100 events a second. Each stored event took a little over 200 bytes on disk in the same test; allow 200 to 400 bytes, so a million events is a few hundred megabytes.
