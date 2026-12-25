# LLM runtime network hosts

Normal adapter code performs no direct external requests. All artifact traffic
uses B1's trusted catalog/downloader and its redirect checks, on an explicit
user install action. There is no startup update check or telemetry.

| Host | Purpose | Trigger |
| --- | --- | --- |
| github.com | Immutable official ggml-org/llama.cpp release asset URL | User engine install |
| api.github.com | Public immutable release/catalog metadata refresh, if B1 supports it | Explicit catalog refresh |
| release-assets.githubusercontent.com | GitHub's signed release-asset redirect | Same pinned install; approved in task ROE exception |
| objects.githubusercontent.com | GitHub release object redirect | Same pinned install |
| huggingface.co | Public model metadata and pinned model resolve URLs | User model install; blocked on this PC |
| hf-mirror.com | China mirror of the same pinned logical model bytes | User mirror/model install |
| *.hf.co, including cas-bridge.xethub.hf.co | HF logical-file CDN redirect; query signatures are never logged | Same pinned model install |
| modelscope.cn | Catalog-approved identical file mirror | Explicit model install; unsupported redirected hosts fail closed |
| 127.0.0.1 only | Private llama-server; optional user-installed Ollama comparison | Local inference/explicit benchmark |

All external URLs are HTTPS, catalog-pinned and checked at every redirect. No
local paths, hardware snapshots, user identifiers or environment data are sent
to these hosts. The optional smoke helper uses the fixed b12977 CPU archive and
<=150 MiB GGUF only, logs hosts without signed query strings, then runs with
loopback traffic only. No other downloaded executable is authorized by it.
