# Local Hub integration records

The active integration is local branch `feat/local-hub-integration`, created from
`feat/local-hub-base` at `301e1033`. B0 platform/standalone checkpoint `cc557e1c`
is merged with --no-ff at `1238a390`.
B6 QQ connectors audited head `ad743387` is merged with --no-ff at `00da1ca5`;
33 connector tests, 15 platform tests, registry and 2 standalone checks passed.
QQ remains experimental with realAccount:NOT_RUN.
B1 hardware/catalog/downloads audited head `ed45dfab` is merged with --no-ff at
`7c3e573d`; B1's 32 tests, 16 platform tests, registry and 3 standalone checks
passed. Builtin catalog trust remains false and the native chooser is disabled.

Authoritative per-delivery approvals, exact head/merge SHAs, conflict decisions,
commands and evidence are recorded outside Git at
`D:/our free model/.ofm-task-data/local-hub/handoff/MERGE_LOG.md`.
Builder source is executed only after the orchestrator approves its exact SHA.
Tests are focused and serial; synthetic results never establish VERIFIED-REAL.

The generated standalone web assets are rebuilt by the approved generator only
after B7 is merged. No unapproved builder delivery is recorded as integrated.
