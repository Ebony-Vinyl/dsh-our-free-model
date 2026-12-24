# Hugging Face market egress

All traffic follows an explicit privileged user's search/detail/files/README,
download-plan or download action. Construction, status and import listing are
offline. No analytics, automatic updates, telemetry or credential discovery.

- `hf-mirror.com`: primary public HF search, detail, pinned tree/README and file GET/HEAD.
- `huggingface.co`: fallback for those same operations.
- `cdn-lfs*.hf.co`, `cdn-lfs*.hf-mirror.com`: HTTPS LFS redirects only; each
  hostname must match `cdn-lfs(?:-[a-z0-9]+)*` exactly.
- `us.aws.cdn.hf.co`: HTTPS HF AWS CDN redirects only; exact hostname.
- `cas-bridge.xethub.hf.co`, `*.xethub.hf.co`: HTTPS HF Xet redirects only;
  metadata requests accept valid DNS subdomains ending in `.xethub.hf.co`.
  Download plans use an exact bounded allowlist: `cas-bridge.xethub.hf.co` and
  `transfer.xethub.hf.co`, plus the AWS and existing LFS hosts above.

All other hosts are denied, including bare `xethub.hf.co`, unrelated HF
subdomains and suffix lookalikes such as `evil.xethub.hf.co.evil.test`.

HTTPS port 443 only, no userinfo, fragments or local file data. Metadata requests
carry the public query/repository/revision only. Optional HF Bearer comes solely
from `ctx.secrets` key `market.huggingface.token`, or an explicit download request;
never URLs, logs, public DTOs or disk cache. Redirects to a different host strip
Authorization and If-None-Match; CDN requests never carry the HF Bearer.
File URLs pin the detail SHA, never mutable latest.
Download transport is B1's sole Range/resume/hash/store implementation.

The live smoke uses **hf-mirror.com only**, GET metadata, no token and no weights.
