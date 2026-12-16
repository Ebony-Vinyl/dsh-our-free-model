# Voice network hosts

No voice module constructor, status read, profile operation, text normalization,
reference preparation, clone check or test phones home. Every asset/cloud action
is initiated by the user through existing authenticated management/jobs; no
telemetry, update polling, key pool, tunnels or silent cloud fallback.

| Host | Purpose | Trigger / boundary |
| --- | --- | --- |
| github.com | Fixed version engine release/code archive | Explicit install; reviewed signed catalog only |
| api.github.com | Release metadata for research/catalog maintenance | Explicit review, not runtime latest resolution |
| raw.githubusercontent.com | Pinned source/LICENSE review | Explicit review; fetched code never evaluated |
| codeload.github.com | Pinned GPU code archive | Explicit reviewed pack install |
| objects.githubusercontent.com | Official release CDN | Only pinned release redirect |
| release-assets.githubusercontent.com | Official release CDN | Only pinned release redirect; narrow CPU smoke authorized by orchestrator |
| huggingface.co / *.hf.co | Exact model files | User-triggered; blocked on this PC, no runtime fallback |
| hf-mirror.com | CN model mirror | User-triggered exact artifact/digest; not trusted by URL alone |
| modelscope.cn | Alternative model mirror | User-triggered exact artifact/digest; model license separate |
| pypi.org / files.pythonhosted.org | Future reviewed uv environment preparation | Verification lab only; pinned offline pack installed on user action, no runtime pip install |
| EAC catalog and speech | Paused | No discovery, text, audio or credentials sent |

No prompts, recordings, transcripts, local paths or secrets are sent to metadata or download hosts.

Builder command-level network records and timestamps:
`D:\our free model\.ofm-task-data\local-hub\evidence\voice\NETWORK_LOG.md`.
No credentials were read and no authenticated cloud request was made by B4.
