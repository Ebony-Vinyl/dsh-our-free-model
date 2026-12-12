# MCP network policy

Default: no public outbound network. `mount.mjs` creates no listener. B0 mounts its
handler on the existing loopback-only standalone listener; every request has an
exact Host fence, numeric loopback remote peer and a revocable scoped capability.
Browser Origin headers are rejected. Management cookies/forwardKey are not MCP
capabilities. No credential/token appears in an agent config or command argv.

`bridge.mjs` uses the existing OFM HTTP MCP client to connect to the private
descriptor's numeric HTTP loopback address. It exposes the existing OFM MCP host
over stdio. `binding-client.mjs` uses the existing direct loopback transport, no
environment proxy, redirects or public-host fallback. Hook payloads contain only
whitelisted final-event fields; text is filtered locally before loopback upload.

Mouth/eyes call injected ports. Their backend's host/network policy remains with
B4/B2/B0. They never download models, discover account keys or phone home.
