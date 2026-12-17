# Hardware/catalog/download egress

Hardware probes are local read-only commands. Imports/constructors/list/read/fit
never perform network requests. Every request is triggered by an authenticated
end-user download/install or explicit catalog Refresh operation, through B0's
injected `network.fetch`. No telemetry and no credentials attached.

| Host | Purpose | User trigger |
| --- | --- | --- |
| `hf-mirror.com` | Pinned GGUF/model bytes; preferred mirror on owner PC | Download/install selected entry |
| `huggingface.co` | Pinned original model bytes; fallback (blocked on owner PC) | Download/install selected entry |
| `modelscope.cn` | Only catalog-mapped identical bytes, no inferred mirrors | Download/install an entry naming it |
| `cdn-lfs.huggingface.co`, `cdn-lfs.hf.co`, `cdn-lfs-us-1.hf.co`, `cdn-lfs-eu-1.hf.co`, `cas-bridge.xethub.hf.co` | HTTP logical-file LFS/Xet redirects, only when named in entry | Same download |
| `cdn-lfs.hf-mirror.com`, `cdn-lfs-us-1.hf-mirror.com`, `cdn-lfs-eu-1.hf-mirror.com`, `cdn-lfs-cn-1.hf-mirror.com`, `cdn-lfs-cn-2.hf-mirror.com`, `cdn-lfs-cn-3.hf-mirror.com` | Mirror CDN redirects, exact finite per-entry allowlist | Same download |
| `www.modelscope.cn`, `cdn.modelscope.cn` | Supported ModelScope redirect names; only enabled by an entry | Same download |
| `github.com` | Pinned official llama.cpp release archives and runtime packs | Engine install/download |
| `release-assets.githubusercontent.com`, `objects.githubusercontent.com` | GitHub release asset redirects, only named entries | Same engine download |

License/source URLs in catalog DTOs are provenance, not automatic fetch targets.
The signed refresh source is host-configured on one of the public catalog hosts
above and has no runtime default URL. Redirect URLs with expiring signatures are
never persisted or logged. Arbitrary wildcard subdomains are not allowed. A new
CDN domain fails closed until catalog/policy review; no DNS/user path/hardware
information is uploaded.

B1 development called no external host. HTTP fixture tests use an injected
capability mapping catalog URLs to a tiny `127.0.0.1` server; production HTTPS
and per-entry redirect checks remain enabled.
