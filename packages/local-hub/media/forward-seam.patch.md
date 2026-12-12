# Proposal for B0: existing /v1 forward seam

This is a reviewable proposal; B3 did not edit `src/forward.js`, service assembly,
registry, catalog, aggregate settings, packaging or frontend. Keep the existing
enabled gate, forwardKey check, loopback policy and bounded JSON body reader.

1. In B0's sole factory registration, import `createMediaModule` from
   `./media/index.mjs`. Capture the instance in the standalone assembly closure:

   ```js
   let localMediaModule
   const mediaFactory = async ctx => {
     localMediaModule = await createMediaModule(ctx)
     return localMediaModule
   }
   // Include mediaFactory once in B0's explicit factories array.
   // After registry construction, when Local Hub is enabled:
   const localMediaGateway = createMediaGateway(localMediaModule)
   // Expose as media.localHub on the existing startForwardServer media object.
   ```

2. Add the following block inside `startForwardServer`'s `handle`, after the
   existing forwardKey check and audio dispatch, before text-only routes:

   ```js
   const imageGeneration = req.method === 'POST' && path === '/v1/images/generations'
   const videoGeneration = req.method === 'POST' && path === '/v1/videos/generations'
   if (media?.localHub && (imageGeneration || videoGeneration)) {
     const controller = new AbortController()
     const abort = () => controller.abort()
     const close = () => { if (!res.writableEnded) abort() }
     req.once('aborted', abort)
     res.once('close', close)
     try {
       const body = await readBody(req)
       const result = imageGeneration
         ? await media.localHub.images(body, { signal: controller.signal })
         : await media.localHub.videos(body)
       if (!res.destroyed) json(res, videoGeneration ? 202 : 200, result)
     } catch (error) {
       // Fixed shared error code only. Never pass raw upstream error.message.
       const safe = typeof error?.code === 'string' && /^LH_[A-Z_]+$/.test(error.code)
         ? error.code : 'LH_OPERATION_FAILED'
       if (!res.headersSent && !res.destroyed) {
         const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500
         openAiError(res, status, 'invalid_request_error', safe)
       } else res.destroy()
     } finally {
       req.removeListener('aborted', abort)
       res.removeListener('close', close)
     }
     return
   }
   ```

3. `createMediaGateway` is exported by `packages/local-hub/media/gateway.mjs`.
   `images(body,{signal})` returns the synchronous OpenAI-shaped JSON result;
   `videos(body)` returns a custom job DTO for a 202 response. Neither returns
   sidecar ports/tokens/absolute paths. Do not apply `publicJson` to base64 media
   output: that validator's string bound is for DTOs, while the gateway has its
   own total media response bound. The JSON reader must retain its existing byte
   and time limits; no raw workflow or arbitrary URL is accepted.

4. Core `/api/management/local-hub/jobs/:id` and its cancel route already own GUI
   polling and cancellation. If forwardKey-only clients need video polling, B0
   should add a narrow media-owned `/v1/videos/jobs/:id` GET/cancel adapter using
   `mediaService(module).queue.owns(id)` and the same Jobs authority. Do not expose
   all management jobs, installs or gallery files via a general forwardKey route.
   This extra forward polling seam is a proposal, not an implemented endpoint.

5. Add raw JSON workflows/fixtures/manifest to the deterministic hub packaging
   closure, and register the focused test glob. Importing `.mjs` alone is not
   enough to ship these JSON assets. B3 changed no generated web files.

Executable trust remains B0/B1-owned. Engines expose a host-only optional
`verifyExecutable({path,sha256,size}) -> Promise<boolean>` for checking an active
installation's local manifest. This must be composed with B1's trusted catalog
and per-executable provenance policy; an archive member hash observed locally is
not independently published publisher provenance. No execution bypass is added.

The media factory already registers the privileged management routes for engine
install/verify/start/stop and `GET /engines/media/:id/models`. The inventory is
an advisory relative-ID projection, not a source of trusted catalog bindings.
Keep these routes behind management auth; the forwardKey seam above must not
expose them. B3 retains `UNSUPPORTED_7Z` before any Comfy portable download.
B0 checkpoint `cc557e1c4d7cc2046741ed3481ad3bff753d69c3` is merged; its
16 GiB / 100000-entry, cancellable archive contract resolves the former shared
2 GiB blocker. B3 passes the job signal and a conservative 10000-entry limit.
The inert TAR integration fixture proves the committed `ctx.archive.extract`
call contract only; review/verification of real vendor layouts, dependencies
and executable trust still gates large portable installs. Real engine/GPU
inference remains `NOT_RUN`.
