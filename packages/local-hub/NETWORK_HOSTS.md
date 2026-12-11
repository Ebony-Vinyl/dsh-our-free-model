# Local Hub platform network hosts

None. The platform opens no listener and makes no outbound request. It mounts on
standalone's authenticated management/gateway listener. Reviewed module transports
declare their own user-triggered hosts; no unrestricted fetch fallback is supplied.

The gateway uses the existing aggregate/local-models host-only loopback transport.
Private engine addresses and temporary credentials never enter public DTOs.
