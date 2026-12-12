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

The gateway uses the existing aggregate/local-models host-only loopback transport.
Private engine addresses and temporary credentials never enter public DTOs.
