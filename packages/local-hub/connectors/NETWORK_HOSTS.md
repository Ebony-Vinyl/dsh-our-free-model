# Connector runtime hosts

No network activity occurs on module construction. QQ starts only after a privileged
owner action. Reconnect/token refresh continue automatically until Stop/Logout.

| Host | Purpose | Trigger and restriction |
| --- | --- | --- |
| `api.bot.qq.com` | Token issuance, `/gateway/bot`, passive messages, stream messages, media prepare/finish/merge | Explicit QQ Start; HTTPS only through injected host transport. No arbitrary API origin in UI. |
| Exact WSS host returned by authenticated `/gateway/bot` | Gateway events, heartbeat, Identify, Resume | While enabled; WSS, port 443, QQ-owned `qq.com` suffix; URL supplied by QQ only, no credentials/hash. Host network policy may narrow further. |
| Exact QQ media CDN hosts approved after owner capture | Authorized inbound image/WAV download | Empty by default. Both exact event URL and exact approved host required; DNS pinned to public addresses; HTTPS; redirects rejected; byte limits. No wildcard CDN permission. |
| Exact QQ COS upload hosts returned by upload_prepare and approved by owner | PUT chunks | Empty by default. Exact signed URL comes from authenticated QQ API; same DNS/IP/redirect policy. No authorization header forwarded. |
| Loopback common model/media ports | Model, vision, ASR, TTS | In-process injected service capability; no connector-owned inference listener. Existing cloud-provider declarations apply only if owner explicitly chose one. |

Actual QQ media/CDN/COS production host set: **UNVERIFIED**, REAL-ACCOUNT **NOT_RUN**.
Examples from documentation are not a blanket host allowlist. `mediaHosts` and
`uploadHosts` are exact host names from an owner-approved capture, not suffixes.

No relay, webhook listener, OneBot, QR connector, tunnel, telemetry, external config
writer or third-party account client is enabled. Simulator uses only ephemeral
`127.0.0.1` HTTP/WS and synthetic credentials, and is never imported by production.
