# Agents network policy

No outbound public host is enabled by default. Detection/config writing is local
only; no version checks, telemetry, registry lookup, package installs or downloads.

On the end user's Install/Test action, the fixed stdio bridge and hook helper
contact only numeric loopback on the existing standalone listener. A private
descriptor supplies independent MCP/hook capabilities, never a provider key.
Provider base-URL changes are a separate opt-in and permit numeric HTTP loopback.
No real CLI is executed by the installer/test runner.

Optional vision cloud hosts belong to the selected host-owned provider, described
in `../vision/NETWORK_HOSTS.md`; agent code cannot select one or supply credentials.
