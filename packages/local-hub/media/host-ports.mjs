import { mediaFail } from './errors.mjs'

/**
 * B0/B1 host adapter, deliberately fail-closed. No child_process fallback.
 * network.loopbackFetch(url, RequestInit) -> Promise<Response>; numeric IPv4
 * loopback only, redirects rejected, no inherited proxy env, AbortSignal honored.
 * process.reservePort({host:'127.0.0.1'}) -> {port, release():Promise<void>}.
 * process.spawn(argv, {cwd,env,signal,onStdout,onStderr,onExit}) ->
 *   {pid:number, stop():Promise<void>}.
 *   stop MUST confirm the whole owned process tree exited. Readiness is bounded
 *   HTTP polling; raw Comfy listener ownership/isolation remains experimental.
 *   Cancellation during startup also stops a late spawn result.
 * archive.extract(archive,destination,{maxFiles,maxBytes,maxRatio,signal}) -> Promise<{files:[]}>;
 *   inspect BEFORE extraction: traversal, ADS, links/reparse/hardlinks, duplicate
 *   names, collisions and compression bombs; never execute archive content.
 * downloads.ensure({entryId,fileNames?},job) -> {files:[{path,sha256,size}]}; signed
 *   catalog admission + immutable SHA256/length, bytes under hub downloads dir.
 * entryRef is a catalog ID, never a caller-supplied URL/archive/executable.
 */
export function mediaHostPorts(ctx, overrides = {}) {
  return {
    fetch: overrides.fetch ?? ctx.network?.loopbackFetch?.bind(ctx.network),
    reservePort: overrides.reservePort ?? ctx.process?.reservePort?.bind(ctx.process),
    spawn: overrides.spawn ?? ctx.process?.spawn?.bind(ctx.process),
    extractArchive: overrides.extractArchive ?? ctx.archive?.extract?.bind(ctx.archive),
    ensure: overrides.ensure ?? ctx.downloads?.ensure?.bind(ctx.downloads),
  }
}
export function requirePorts(ports, names) {
  for (const name of names) if (typeof ports[name] !== 'function') mediaFail('HOST_PORT_MISSING')
}
