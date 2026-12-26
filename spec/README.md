# Shared test cases

goodwill has more than one edition. The files here are test cases written as data, so that every edition
is checked against the same expectations and they cannot quietly drift apart. Each edition's own tests read
them.

| File | What it pins down |
|---|---|
| `location.json` | How a location supplied by a trusted sender is cleaned up before it is stored |

A change to behaviour that both editions share starts here: change or add the case, then make each edition pass.
