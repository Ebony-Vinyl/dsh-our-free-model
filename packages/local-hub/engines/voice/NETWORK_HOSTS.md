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
| integrate.api.nvidia.com | Existing NVIDIA catalog/provider | User-authorized existing provider path; no default request |
| build.nvidia.com / docs.nvidia.com / www.nvidia.com | Documentation, API inventory and trial legal notice | Explicit read-only review; not inference authority |
| 877104f7-e885-42b9-8de8-f6e4c6303969.invocation.api.nvcf.nvidia.com | Existing stock Magpie REST TTS | Explicit BYO-key + trial acknowledgement, existing multimodal.js authority |
| 1598d209-5e27-4d3c-8079-4751568b1081.invocation.api.nvcf.nvidia.com | Existing Parakeet REST ASR | Explicit BYO-key + upload authorization, existing multimodal.js authority |
| grpc.nvcf.nvidia.com | R5 future streaming verification target | No gRPC implementation/dependency in B4; not called |
| 127.0.0.1 | Host-reserved authenticated GPU sidecar | Local selected engine only, per-session auth file/token; never serialized |

Raw prompts, recordings, transcript text, local paths or secrets are not sent to
metadata/download hosts. A selected NVIDIA request intentionally sends authorized
speech text/audio to its named NVCF endpoint through the existing provider. Key
handling stays with the host provider. No reference audio is sent by NVIDIA B4
because hosted zero-shot is unsupported.

Builder command-level network records and timestamps:
`D:\our free model\.ofm-task-data\local-hub\evidence\voice\NETWORK_LOG.md`.
No credentials were read and no authenticated cloud request was made by B4.
