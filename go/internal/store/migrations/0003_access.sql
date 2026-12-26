-- Who may see what. An administrator sees every site. Anyone else sees only
-- the sites listed for them here: as a viewer (the figures) or as a manager
-- (the figures and the site's setup page).
alter table users add column admin integer not null default 0;

-- Until now every account saw everything, so every account there already is
-- stays that way. Accounts made from here on start with nothing.
update users set admin = 1;

create table access (
    user_id integer not null references users(id) on delete cascade,
    site_id integer not null references sites(id) on delete cascade,
    level   text    not null check (level in ('viewer', 'manager')),
    primary key (user_id, site_id)
) without rowid;
