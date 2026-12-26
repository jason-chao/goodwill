# Changes to an existing database

`schema.sql` describes the whole database and makes whatever is missing, but it cannot add a column to a
table that already exists. The files here do that, one per change, numbered in the order they were made.

| File | What it adds |
|---|---|
| `0002-visitor-network.sql` | `tz`, `asn`, `network`, `http`, `tls` and `colo` on `events`, for the visitor's timezone, network, HTTP and TLS version and the host's data centre |

**On your own server** there is nothing to do: at every start the program compares the tables with
`schema.sql` and adds the columns that are missing.

**On Cloudflare** run the file against the database *before* deploying the new version:

```sh
npx wrangler d1 execute goodwill --remote --file migrations/0002-visitor-network.sql
```

The version already running takes no notice of the extra columns, while the new one is made to store them, so the order matters. (Should the order go wrong, the new version
notices, stores events without those six values and says so in its log until the file has been run.) Running a file twice fails with "duplicate column name" and changes nothing.

A new installation needs none of these: `schema.sql` already has every column.
