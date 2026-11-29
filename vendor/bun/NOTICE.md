# Bundled Bun runtime

OFM redistributes the unmodified official Bun 1.4.5 Windows x64 baseline
executable. Node continues to be supplied by the DSH host.

- Upstream: https://github.com/oven-sh/bun
- Pinned source: a7733435cf40429e3b35c36072769df2052b80f1 (bun-v1.4.5)
- Archive: https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-windows-x64-baseline.zip
- Archive SHA-256: 3c081c73865e7a3453a9d514cc2ba3d699880621bcf67bb17241ff5194cb1d4b
- Executable SHA-256: e06ad0864463c68892ae71a2a64af7eae1585cac5dd9b80bc042f45605587cb1

`LICENSE` is the verbatim upstream LICENSE.md at that revision, including its
linked-library and polyfill notices. Bun itself is MIT-licensed; statically
linked JavaScriptCore/WebKit components include LGPL terms. Upstream provides
rebuild and relinking instructions and the complete pinned source here:
https://github.com/oven-sh/bun/blob/a7733435cf40429e3b35c36072769df2052b80f1/LICENSE.md
https://github.com/oven-sh/bun/tree/a7733435cf40429e3b35c36072769df2052b80f1

OFM changes only the distribution encoding: gzip split into files of at most
4 MiB. `runtime.json` records all digests and sizes. First use verifies these
bytes and restores the executable into the private plugin data directory.
No installation-time or runtime download is performed. An explicit
OUR_FREE_MODEL_BUN native executable path takes priority.

To reproduce, download the archive above and run:

    node scripts/build-bun-payload.mjs --archive /path/to/bun-windows-x64-baseline.zip
    node scripts/build-bun-payload.mjs --check

Only Windows x64 is bundled. Other platforms retain external Bun discovery.
