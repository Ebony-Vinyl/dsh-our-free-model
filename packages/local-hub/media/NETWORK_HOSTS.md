# Media network policy

Normal inference uses numeric `127.0.0.1` HTTP/WebSocket only. Constructors do
not contact a network, launch a child, download a model, install a Python package
or check upstream versions. Prompts, local paths, environment, usernames and
media files are never sent to a public host by this module.

| Host | Purpose | Trigger / authority |
| --- | --- | --- |
| `github.com` | Exact sd.cpp / ComfyUI release asset URLs pinned in descriptors | Explicit Install, admitted by B1's signed catalog/downloader |
| `api.github.com` | Public release asset size and publisher digest research | Developer read-only research; not a runtime auto-update path |
| `objects.githubusercontent.com` | GitHub release storage if a reviewed redirect uses it | Explicit Install; B1 must approve the exact redirect chain |
| `release-assets.githubusercontent.com` | GitHub release storage if a reviewed redirect uses it | Explicit Install; host requires admission before contact |
| `raw.githubusercontent.com` | Immutable code license / API reference text | Explicit catalog research/refresh only; not needed for generation |
| `huggingface.co`, `*.hf.co` | Exact revision-pinned model files / publisher metadata | Explicit user model Install through B1; blocked on the development PC |
| `hf-mirror.com` | Revision-pinned model mirror; same publisher identity/license | Explicit user model Install through B1 |
| `modelscope.cn` | Reviewed revision/digest-pinned alternative model mirror | Explicit user model Install through B1 |

These are required-host declarations, not an unrestricted downloader allowlist.
No runtime URL can be supplied in a prompt, workflow, model selector or generation
request. B1 still enforces signed admission, host/redirect policy, size and SHA256.
The developer contacted only `api.github.com` for two anonymous public metadata
GETs; the exhaustive timestamp/URL audit is in the external handoff evidence.
No GitHub asset redirect, model host or large payload was contacted by B3.

No PyPI/npm install, 7-Zip download, Manager/custom-node install, Civitai, cloud
partner node, telemetry, tunnel or public engine listener is implemented here.
Kaggle is an ops-only verification resource, outside the desktop runtime policy.
