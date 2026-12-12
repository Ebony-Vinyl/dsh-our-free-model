# Vision network policy

No public outbound host is enabled by default. Local image validation, metadata
removal and description cache need no network. `ctx.vision.describe` is an injected
host port; `locality:'local'` requires no cloud opt-in. Unknown/cloud locality is
refused unless the end user separately enables cloud vision for that agent.

Optional cloud inference is BYO and user-triggered. B0 must supply the selected,
credential-owning provider and list its exact approved host in its provider
policy. This module has no built-in dependency on New API, NVIDIA or any cloud.
The sanitized image and question are sent only through that explicit port.

Remote source images are disabled unless `remoteHosts` contains that exact HTTPS
hostname AND `ctx.network.fetchImage` exists. That host port must resolve/validate
public addresses on the actual connection, block private/link-local/metadata/
loopback targets and DNS rebinding, reject redirects, ambient proxy credentials,
cookies and unauthorized headers, and enforce deadlines/byte limits. The local
module additionally checks scheme, userinfo, host allowlist, MIME and streamed
bytes. B0's default `loopbackFetch` cannot implement this policy and is never used
as a fallback. No SSRF-safe public fetch port was added in B5; URL mode therefore
returns NOT_READY unless one is explicitly injected.
