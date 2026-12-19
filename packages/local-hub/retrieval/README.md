# Local Hub hybrid retrieval

`createRetrievalModule(ctx, options = {})` is a synchronous ESM factory returning
`{ id: 'retrieval', routes, engines: [], capabilities, snapshot, close }`.
The capabilities `rag.hybrid` and `rag.citations` are experimental with `TESTED`
evidence. The module uses only Node built-ins and existing Local Hub authorities.
The integration owner registers the factory in `packages/local-hub/registry.mjs`.

## Management routes

All paths are relative to `/api/management/local-hub` and require the existing
privileged management session.

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| POST | `/rag/documents` | `id?`, `title?`, `sourceUri?`, `text`, `metadata?` | `{document, chunks}` |
| GET | `/rag/documents` | none; query `limit?`, `cursor?` | `{documents, total, nextCursor}` |
| DELETE | `/rag/documents/:id` | `{}` | `{deleted:true}` |
| POST | `/rag/search` | `query`, `topK?`, `keywordWeight?`, `vectorWeight?`, `rerank?` | `{results}` |
| POST | `/rag/answer` | `query`, `topK?`, `model?` | `{answer, citations, usedChunks}` |

An omitted document ID becomes a UUID. Reusing an ID replaces that document and
its chunks; creation time survives a replacement. Document IDs use 1–120 ASCII
letters, digits, dots, underscores or hyphens and cannot contain `..`. Deleting an
unknown document returns `LH_NOT_FOUND`. Documents return metadata, size, hash,
chunk count and timestamps, without the original text or vectors. Upload results
return at most 100 chunk metadata records; larger uploads add `totalChunks` and
`truncated:true`. The full upload is indexed.

Document listing defaults to 100 records, with a maximum of 100. `nextCursor` is
an offset string or `null`. Search defaults to 10 results, with a maximum of 100;
answers default to 5 excerpts, with a maximum of 20. Query strings allow at most
8000 UTF-16 code units. Responses are checked using `publicJson`; a large page or
search result is reduced to fit the existing public response budget. Search adds
`truncated:true` when this reduces the returned result count. Concurrent writes
and retrieval operations share a serial queue.

## Chunking and ranking

Chunks target 1000 UTF-16 code units, preferring paragraph boundaries in the
800–1200 range and then whitespace. Long paragraphs are split without breaking
surrogate pairs. Short documents and the final remainder may be shorter than
800. Chunks preserve all original characters without overlap; `charStart` is
inclusive and `charEnd` is exclusive, directly usable with `text.slice()`.
`contentHash` is SHA-256 over each chunk's UTF-8 text.

Pages are `null` unless the document contains form-feed page separators or
`metadata.pages` contains ordered, nonoverlapping
`{pageNumber, charStart, charEnd}` ranges. Page numbers are positive integers.
Each citation contains exactly:

```js
{ chunkId, documentId, title, sourceUri, charStart, charEnd, pageStart, pageEnd }
```

BM25 uses `k1=1.5`, `b=0.75`, Unicode-normalized English words and overlapping
Chinese character bigrams. A single Chinese character remains a token. Hybrid
ranking uses weighted reciprocal rank fusion with `k=60` and equal default
weights. BM25 and cosine scores are returned for inspection and are never added
directly. Weights can be 0–1000; both cannot be zero. With no embedding port,
retrieval uses BM25 and `vectorScore:null`; a zero keyword weight is rejected.

## Host ports

```js
createRetrievalModule(ctx, {
  embed: async ({ texts, signal }) => ({ vectors: await embedTexts(texts, signal) }),
  chat: async ({ model, messages, stream, max_tokens, signal }) =>
    complete({ model, messages, stream, max_tokens, signal }),
})
```

`options.embed` is the only embedding source. Its result can be an array of
vectors, `{vectors}`, or an OpenAI-style `{data:[{index,embedding}]}`. Batches
contain at most 64 texts. Vectors have 1–8192 finite components, a nonzero norm,
and one dimension across the corpus and queries. Mismatched dimensions return
`LH_INVALID_INPUT` before committing the document. Vectors are stored separately
and read shard by shard during search. A corpus previously indexed without an
embedding port acquires missing vectors on its first hybrid search.

Answers use `options.chat`, or `ctx.providers.chat` when supplied. Missing chat
returns `LH_NOT_READY`. The port accepts a nonstreaming OpenAI request, with the
abort signal in the request and a third `{signal}` argument. A callback in the
second argument can accept OpenAI content deltas. Supported final results are a
string, `{answer}`, `{text}`, or `{choices:[{message:{content}}]}`. Answers must
contain valid source-number references such as `[1]`; missing or out-of-range
references return `LH_INTERRUPTED`. `citations[n-1]` corresponds to `[n]`, and
`usedChunks` counts the retrieved source excerpts. Empty retrieval returns an
explicit no-source answer and never calls chat. Source excerpts are labelled as
untrusted data in the prompt. Answer generation is bounded to 16000 characters.

The module has no network fallback and never resolves model credentials. All
network access belongs to the host-injected ports. Closing the module aborts
active operations and waits for them; host ports must honour the supplied signal.

## Storage and limits

The shared Hub store must allow the `retrieval` area and the registry must permit
the upload route's 16 MiB JSON transport budget. The actual text limit is
2 MiB in UTF-8 bytes; transport headroom covers JSON escaping. The corpus limit is
20000 chunks. Metadata must be a public JSON object of at most 16 KiB and 8000
nodes. Titles allow 512 characters and source URIs 2048. Existing `publicJson`
restrictions also apply to indexed data and public metadata.

All reads and writes use `ctx.store`; `ctx.store.dataDir` must be the Hub-private
root. Every access first checks the existing filesystem `boundary` authority.
The layout is:

```text
retrieval/documents.json                 derived document manifest
retrieval/chunks.json                    authoritative commit manifest
retrieval/documents-<revision>-<nonce>-<n>.json
retrieval/chunks-<revision>-<nonce>-<n>.json
retrieval/vectors-<revision>-<nonce>-<n>.json
retrieval/parts-<revision>-<nonce>-<kind>-<n>.json
```

Every data or manifest shard stays below 512 KiB and 10000 JSON nodes, so existing
`publicJson` limits apply independently to every file. Text chunks and vectors
use distinct shards associated by chunk ID. Two levels of manifest references
keep the top-level files bounded even with 20000 high-dimensional vector shards.
The derived document manifest is written before the authoritative chunks commit.
On restart, a missing commit means an empty corpus; a document-manifest revision
mismatch is repaired from the authoritative commit. Hashes, document lengths,
chunk coverage, vector dimensions and manifest associations are checked when
read. Partial uncommitted shards and older revisions are retained; no files are
deleted automatically. Logical document deletion removes active references.

## Validation and boundaries

Run on Node 24:

```powershell
node --test "packages/local-hub/retrieval/tests/*.test.mjs"
```

The suite uses the actual Hub store and real `http.createServer` embedding,
management and chat endpoints. It exercises chunk boundaries, BM25, weighted
RRF, citations, dimension rejection, document maintenance, maximum-size uploads,
safe sharding, restart recovery, pagination and concurrent writes.

Node v24.11.1 does not resolve a directory argument as a test entry:
`node --test packages/local-hub/retrieval/tests/` fails with `MODULE_NOT_FOUND`.
The glob command above runs every test file in that directory.

There is no reranker implementation: `rerank:true` returns `LH_NOT_SUPPORTED`.
There is no PDF/HTML ingestion, OCR, embedding model downloader, vector ANN index,
or automatic shard compaction. Text must be supplied directly; vector search is
an exact scan. Citation-number validation establishes source links, while factual
grounding still depends on the selected chat model. Tests verify host port
behaviour using local auxiliary services; they do not establish production model
quality or a real external-provider validation.
