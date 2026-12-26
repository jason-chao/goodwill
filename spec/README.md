# Shared test cases

goodwill has more than one edition. The files here are test cases written as data, so that every edition
is checked against the same expectations and they cannot quietly drift apart. Each edition's own tests read
them.

| File | What it pins down |
|---|---|
| `kinds.json` | The number stored for each kind of event |
| `location.json` | How a location supplied by a trusted sender is cleaned up before it is stored |
| `network.json` | How what a trusted sender or the host says about a visitor's connection (timezone, network, HTTP and TLS version, data centre) is checked before it is stored. The TypeScript edition keeps these; the Go edition does not yet |
| `enrich.json` | What is kept of a request: browser, operating system and device from the user agent; screen class; language; host, page path and campaign parameters; referrer; channel; event properties |
| `dashboard-events.json` | A fixed set of events for the dashboard queries to run on |
| `dashboard-results.json` | What each dashboard query returns for those events: headline numbers, time series, breakdowns, filters, event properties, realtime and daily views |

A change to behaviour that both editions share starts here: change or add the case, then make each edition pass.
