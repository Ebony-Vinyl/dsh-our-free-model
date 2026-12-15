# Local Hub platform network hosts

The platform opens no listener. It mounts on standalone's authenticated management
and gateway listener. Reviewed module transports declare their user-triggered hosts;
no unrestricted fetch fallback is supplied.

`shared/catalog-network.mjs` supplies B1's narrow HTTPS GET/HEAD transport on the
finite hosts in `catalog/NETWORK_HOSTS.md`. It attaches no credentials, rejects
request bodies/methods/auth headers and automatic redirect following. B1 separately
checks the selected catalog file's exact redirect hosts and bounds response bytes.
Calls happen only in authenticated explicit refresh/download jobs, never at boot.
No local paths, inventory, prompts, credentials or environment values are uploaded.

The Bun runtime module adds one explicit, user-triggered release download:

| Host | Method | Purpose | Redirect rule |
| --- | --- | --- | --- |
| `github.com` | `GET` | Bun v1.4.5 release archive URL under `oven-sh/bun` | The initial URL is pinned to the release path and has no query string. |
| `release-assets.githubusercontent.com` | `GET` | GitHub's signed release-asset redirect target | Only from the GitHub release URL or the same approved asset host. |
| `objects.githubusercontent.com` | `GET` | GitHub object-storage redirect target | Only from an approved GitHub asset host; no other host, scheme, port, userinfo or hash is accepted. |

The request uses `GET`, `redirect: manual`, no authorization or cookies, and a
no-referrer policy. Each hop is validated before it is fetched. The module
streams the response into a private staging file, enforces the 128 MiB archive
cap, checks the pinned SHA-256, and only then invokes the existing archive and
process authorities. No release check, telemetry, or background request runs at
boot. GitHub's signed query parameters are retained only on the approved asset
host and are never logged or returned in a DTO.

The gateway uses the existing aggregate/local-models host-only loopback transport.
Private engine addresses and temporary credentials never enter public DTOs.

The privileged structured prediction action sends user-submitted SDK tables to `https://ai.api.nvidia.com/v1/structured-data/nvidia/{model}/predictions` only for `kumo-tabular` or `kumo-relational`. It requires a verified Star and the official NVIDIA provider configuration. Redirects are disabled. Local validation never uses this connection.
