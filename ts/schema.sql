-- The whole database. Every statement can be run again safely, so this file is
-- both the first set-up and the upgrade: on Cloudflare run it with
-- "wrangler d1 execute"; on your own server it is applied at every start.
-- A column added to a table that already exists needs more than this file:
-- see migrations/README.md.
--
-- The first seven tables are the same as in the Go edition.

create table if not exists sites (
    id              integer primary key,
    public_id       text    not null unique,
    name            text    not null,
    domains         text    not null default '[]',
    timezone        text    not null default 'UTC',
    salt_interval   text    not null default 'day',
    settings        text    not null default '{}',
    ingest_key_hash blob,
    created_at      integer not null
);

-- One row per site: the current salt only. The old one is overwritten.
create table if not exists salts (
    site_id    integer primary key references sites(id) on delete cascade,
    salt       blob    not null,
    interval   text    not null,
    period     text    not null,
    rotated_at integer not null
);

create table if not exists events (
    id           integer primary key,
    site_id      integer not null,
    ts           integer not null,
    local_day    integer not null,
    local_hour   integer not null,
    kind         integer not null,
    name         text,
    visitor      blob    not null,
    visit        blob    not null,
    host         text,
    path         text,
    title        text,
    ref_host     text,
    ref_path     text,
    channel      text,
    utm_source   text,
    utm_medium   text,
    utm_campaign text,
    utm_content  text,
    utm_term     text,
    browser      text,
    os           text,
    device       text,
    screen       text,
    lang         text,
    country      text,
    region       text,
    city         text,
    tag          text,
    distinct_id  text,
    lcp          real,
    inp          real,
    cls          real,
    fcp          real,
    ttfb         real,
    props        text,
    -- Added later than the rest. A database made before them gains them from
    -- migrations/0002-visitor-network.sql (on your own server, by itself at the next start).
    tz           text,
    asn          integer,
    network      text,
    http         text,
    tls          text,
    colo         text
);
create index if not exists events_site_ts on events (site_id, ts);

create table if not exists property_keys (
    site_id   integer not null,
    event     text    not null,
    key       text    not null,
    type      text    not null,
    last_seen integer not null,
    primary key (site_id, event, key)
) without rowid;

create table if not exists users (
    id            integer primary key,
    username      text    not null unique,
    password_hash text    not null,
    created_at    integer not null
);

create table if not exists auth_sessions (
    token_hash blob    primary key,
    user_id    integer not null references users(id) on delete cascade,
    csrf       text    not null,
    created_at integer not null,
    expires_at integer not null
) without rowid;

create table if not exists kv (
    key   text primary key,
    value blob not null
) without rowid;

-- Tables only this edition uses.

-- Visits that may still continue: which visit each recent visitor is in, and
-- when they were last seen. Rows are removed once a visit has been idle for
-- half an hour, and when the site's salt is replaced.
create table if not exists visits (
    site_id integer not null,
    visitor blob    not null,
    visit   blob    not null,
    last_ts integer not null,
    primary key (site_id, visitor)
) without rowid;

-- People signed in to the dashboard. id is a fingerprint of the cookie's
-- random value, so a copy of this table cannot be used to sign in.
create table if not exists sessions (
    id     text    primary key,
    sub    text    not null,
    who    text    not null,
    method text    not null,
    csrf   text    not null,
    began  integer not null,
    seen   integer not null,
    exp    integer not null
) without rowid;
create index if not exists sessions_sub on sessions (sub);

-- Everyone who has signed in to the dashboard, apart from the emergency way
-- in. sub is how the way they signed in names them: "service:" and the
-- sign-in service's identifier, or "password:" and the account's number.
-- An administrator sees and changes everything.
create table if not exists people (
    id         integer primary key,
    sub        text    not null unique,
    name       text    not null,
    admin      integer not null default 0,
    first_seen integer not null,
    last_seen  integer not null
);

-- Which sites someone who is not an administrator may see, and whether they
-- may also change the site's settings ('viewer' or 'manager').
create table if not exists access (
    sub     text    not null,
    site_id integer not null,
    level   text    not null,
    primary key (sub, site_id)
) without rowid;

-- Every change to the two tables above: who made it, about whom, and what
-- it was, in words. Names are kept as text so that a line still reads
-- after the person has been removed.
create table if not exists access_log (
    id      integer primary key,
    at      integer not null,
    by_sub  text    not null,
    by_name text    not null,
    sub     text    not null,
    name    text    not null,
    what    text    not null
);

-- Daily summaries, so that a page covering months does not read every event.
-- They are worked out from the events table once a day is over, and can be
-- emptied at any time: they are built again from the events.
--
-- They are kept only for sites whose visitors are recognised for one day at a
-- time. For those, nobody is counted on two days and no visit crosses
-- midnight, so the figures of a range of days are the sums of its days.

-- One row for every day that has been summarised, with its headline numbers:
-- a day without events has a row of zeros. exact is 0 when events in the
-- day's hours carry another day (after a change of timezone, for example);
-- such a day is always read from the events instead.
create table if not exists summary_days (
    site_id   integer not null,
    local_day integer not null,
    views     integer not null,
    visitors  integer not null,
    visits    integer not null,
    bounces   integer not null,
    duration  integer not null,
    exact     integer not null,
    built_at  integer not null,
    primary key (site_id, local_day)
) without rowid;

-- Visitors and page views (or events) per value of each thing the dashboard
-- breaks down by; dim is the name of the breakdown, "entry" for entry pages.
-- A missing value is stored as ''.
create table if not exists summary_values (
    site_id   integer not null,
    dim       text    not null,
    local_day integer not null,
    value     text    not null,
    visitors  integer not null,
    count     integer not null,
    primary key (site_id, dim, local_day, value)
) without rowid;

-- What was sent with custom events: how often each value of each property
-- was seen and, where values were numbers, how many, their total, the lowest
-- and the highest.
create table if not exists summary_props (
    site_id   integer not null,
    event     text    not null,
    local_day integer not null,
    key       text    not null,
    value     text    not null,
    count     integer not null,
    visitors  integer not null,
    numeric_n integer not null,
    num_sum   real,
    num_min   real,
    num_max   real,
    primary key (site_id, event, local_day, key, value)
) without rowid;
