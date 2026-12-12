# Hugging Face market egress

All traffic follows an explicit privileged user's search/detail/files/README,
download-plan or download action. Construction, status and import listing are
offline. No analytics, automatic updates, telemetry or credential discovery.

- `hf-mirror.com`: primary public HF search, detail, pinned tree/README and file GET/HEAD.
- `huggingface.co`: fallback for those same operations.
- `cdn-lfs*.hf.co`, `cdn-lfs*.hf-mirror.com`: HTTPS LFS redirects only; each
  hostname must match `cdn-lfs(?:-[a-z0-9]+)*` exactly. Other subdomains are denied.

HTTPS port 443 only, no userinfo, fragments or local file data. Metadata requests
carry the public query/repository/revision only. Optional HF Bearer comes solely
from `ctx.secrets` key `market.huggingface.token`, or an explicit download request;
never URLs, logs, public DTOs or disk cache. Redirects to a different host strip
Authorization and If-None-Match. File URLs pin the detail SHA, never mutable latest.
Download transport is B1's sole Range/resume/hash/store implementation.

The live smoke uses **hf-mirror.com only**, GET metadata, no token and no weights.
