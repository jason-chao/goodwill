-- What the visitor's connection looked like, as far as a trusted sender says:
-- timezone name, the network's number and name, HTTP and TLS version, and the
-- data centre of the network the visitor arrived through.
alter table events add column tz text;
alter table events add column asn integer;
alter table events add column network text;
alter table events add column http text;
alter table events add column tls text;
alter table events add column colo text;
