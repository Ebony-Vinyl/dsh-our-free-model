These ten API graphs are authored OFM assets imported byte-for-byte from R4's
reviewed research manifest. They contain only core-node interface data and no
ComfyUI Python code. `manifest.json` preserves research SHA-256 identities;
`schemas.json` binds each public parameter to fixed graph input locations.

The baseline is experimental. `fixtures/core-object-info.synthetic.json` is an
explicitly synthetic projection of interface facts at ComfyUI source revision
5be6a557ff5171ae6a289b4e00c1794ee0c532c3. It is NOT a captured real-engine
`/object_info`; that capture is NOT_RUN. Execution always validates the entire
graph, required fields, enum/model availability, output slots, links and cycles
against live `/object_info` and the fixed core class allowlist. Missing/custom
nodes fail; nothing installs a node or downloads a model automatically.

Wan2.1's reviewed 1.3B graph is T2V only. R4 did not provide a matching 1.3B I2V
checkpoint/graph or Z-Image/Qwen-Image graphs, so those are not fabricated here.
Wan2.2 has T2V and I2V templates; LTX refers specifically to legacy 2B v0.9.5.
Each schema's `modelId` resolves the separate model license ledger. Wan2GP is
excluded from this distribution.
