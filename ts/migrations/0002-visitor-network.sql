-- What the host or a trusted sender knows about a visitor's connection: timezone, the network's number
-- and name, HTTP and TLS version, and the host's data centre.
--
-- Run this once, before the version that writes these columns is put in place. Running it a second time
-- stops at the first line with "duplicate column name", which does no harm.

alter table events add column tz text;
alter table events add column asn integer;
alter table events add column network text;
alter table events add column http text;
alter table events add column tls text;
alter table events add column colo text;
