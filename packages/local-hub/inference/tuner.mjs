const GiB = 1024 ** 3, MiB = 1024 ** 2
const finite = n => typeof n === 'number' && Number.isFinite(n) && n >= 0
const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max
const codeError = (code, reason) => Object.assign(new Error(code), { code, reason })
const kvBytes = Object.freeze({ f16: 2, q8_0: 34 / 32, q4_0: 18 / 32 })
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Deterministic conservative planner. Estimates are not measured allocations.
 * model paths/session token/port are private inputs; never serialize argv to UI. */
export function planLlamaServer(meta, hw, intent = {}, build = {}) {
  const warnings = [], explanation = []
  const refuse = (reason, memoryBudget) => ({ refused: true, reason, argv: [], explanation, warnings, estimates: { vram: [], ram: null, ...(memoryBudget ? { memoryBudget } : {}) }, tier: 'unknown' })
  const ram = hw?.ram
  const physical = ram?.physicalBytes ?? ram?.totalBytes
  const available = ram?.availableBytes
  if (!finite(physical) || !finite(available)) return refuse('RAM_BUDGET_UNKNOWN')
  if (intent.hostReserveBytes !== undefined && !finite(intent.hostReserveBytes)) throw codeError('LLM_INVALID_TUNING', 'MEMORY')
  const reserveWanted = Math.min(2 * GiB, Math.max(512 * MiB, physical * 0.15))
  // Leave foreground headroom without reserving all currently available RAM.
  const reserve = Math.max(256 * MiB, intent.hostReserveBytes ?? Math.min(reserveWanted, Math.max(512 * MiB, Math.floor(available * 0.3))))
  const hostBudget = Math.max(0, Math.min(available, ram.limitBytes ?? available) - reserve)
  const devices = (hw.devices ?? hw.gpus ?? []).filter(d => (d.backendCandidates ?? [d.backend]).some(b => ['cuda', 'metal', 'vulkan', 'hip', 'sycl'].includes(b)))
  const unified = devices.find(d => d.unified === true)
  const gpus = unified ? [unified] : devices.filter(d => !d.unified && finite(d.freeBytes) && finite(d.dedicatedBytes ?? d.totalBytes) && (d.dedicatedBytes ?? d.totalBytes) > GiB)
  const backend = intent.backend ?? (gpus.length ? ((gpus[0].backendCandidates ?? [gpus[0].backend]).find(b => ['cuda', 'metal', 'vulkan', 'hip', 'sycl'].includes(b))) : 'cpu')
  const selected = backend === 'cpu' ? [] : gpus.filter(d => (d.backendCandidates ?? [d.backend]).includes(backend))
  const budgets = selected.map(d => {
    if (d.unified) return Math.min(hostBudget, finite(d.budgetBytes) ? d.budgetBytes : hostBudget)
    const total = d.dedicatedBytes ?? d.totalBytes
    return Math.max(0, Math.min(d.freeBytes, d.budgetBytes ?? d.freeBytes) - Math.max(d.display ? GiB : 512 * MiB, 0.08 * total))
  })
  const gpuBudget = budgets.reduce((s, n) => s + n, 0)
  const maxGpu = selected.reduce((s, d) => Math.max(s, d.dedicatedBytes ?? d.totalBytes ?? d.budgetBytes ?? 0), 0)
  const tier = !selected.length ? 'tier0' : unified ? 'unified' : maxGpu < 10 * GiB ? '8gb' : maxGpu < 14 * GiB ? '12gb' : maxGpu < 20 * GiB ? '16gb' : maxGpu < 30 * GiB ? '24gb' : '32gb-plus'
  const layers = meta.n_layers
  if (!integer(layers, 1, 10000) || !Array.isArray(meta.tensors) || !meta.tensors.length || meta.tensors.some(t => !finite(t.size))) return refuse('TENSOR_LAYOUT_UNKNOWN')
  const hybrid = /qwen35|qwen3\.5|qwen4|jamba|mamba|rwkv|hybrid/i.test(meta.architecture ?? '')
  if (hybrid && !finite(intent.recurrentStateBytes)) return refuse('HYBRID_STATE_ESTIMATE_REQUIRED')
  const emb = meta.embedding_length, heads = meta.n_head, kvHeads = meta.n_head_kv ?? heads
  const keyDim = meta.head_dim_k ?? (finite(emb) && finite(heads) && heads ? emb / heads : null)
  const valDim = meta.head_dim_v ?? keyDim
  if (![kvHeads, keyDim, valDim].every(n => finite(n) && n > 0)) return refuse('KV_LAYOUT_UNKNOWN')
  const t4 = selected.some(d => /\bT4\b/i.test(d.name ?? '') || String(d.computeCapability) === '7.5')
  let fa = intent.flashAttention ?? (t4 || !selected.length ? 'off' : 'auto')
  if (!['on', 'off', 'auto'].includes(fa)) throw codeError('LLM_INVALID_TUNING', 'FLASH_ATTENTION')
  if (t4) { fa = 'off'; warnings.push('T4_SAFE_PROFILE_NO_BF16_OR_FA2; llama.cpp FA can be calibrated separately') }
  const kType = intent.cacheTypeK ?? intent.cacheType ?? 'f16'
  const vType = intent.cacheTypeV ?? intent.cacheType ?? 'f16'
  if (!(kType in kvBytes) || !(vType in kvBytes)) throw codeError('LLM_INVALID_TUNING', 'KV_TYPE')
  if (vType !== 'f16' && fa === 'off' && !build.quantizedVWithoutFlash) return refuse('QUANTIZED_V_REQUIRES_VERIFIED_BACKEND')
  const slots = intent.parallel ?? 1
  const explicitContext = intent.context !== undefined && intent.context !== null
  const requestedContext = intent.context ?? 4096
  if (!integer(slots, 1, 32) || !integer(requestedContext, 128, 2 ** 24)) throw codeError('LLM_INVALID_TUNING', 'CONTEXT_OR_SLOTS')
  const trainMax = finite(meta.n_ctx_train) && meta.n_ctx_train >= 128 ? meta.n_ctx_train : requestedContext
  let context = Math.min(requestedContext, trainMax)
  const batch = intent.batch ?? (selected.length ? 512 : 256), ubatch = intent.ubatch ?? 128
  if (!integer(batch, 1, 8192) || !integer(ubatch, 1, batch)) throw codeError('LLM_INVALID_TUNING', 'BATCH')
  const modelBytes = meta.tensors.reduce((s, t) => s + t.size, 0)
  const memoryBudget = { physicalBytes: physical, availableBytes: available, limitBytes: ram.limitBytes ?? null, reserveWantedBytes: reserveWanted, reserveBytes: reserve, hostBudgetBytes: hostBudget, gpuBudgetBytes: gpuBudget, modelBytes }
  const perLayer = Array(layers).fill(0), experts = []
  let fixed = 0
  for (const tensor of meta.tensors) {
    const match = /^blk\.(\d+)\./.exec(tensor.name)
    if (match && Number(match[1]) < layers) perLayer[Number(match[1])] += tensor.size
    else fixed += tensor.size
    if (/^blk\.\d+\.ffn_(?:gate|up|down)_exps\.weight$/.test(tensor.name)) experts.push(tensor)
  }
  const isMoe = (meta.n_experts ?? 0) > 1
  if (isMoe && !experts.length && modelBytes > gpuBudget) warnings.push('EXPERT_TENSOR_LAYOUT_UNREVIEWED; using whole-layer placement')
  const scratch = intent.scratchBytes ?? Math.max(256 * MiB, ubatch * emb * 16)
  const extra = (intent.projectorBytes ?? 0) + (intent.visionActivationBytes ?? 0) + (intent.draftBytes ?? 0) + (intent.recurrentStateBytes ?? 0)
  if ([scratch, extra, reserve].some(n => !finite(n))) throw codeError('LLM_INVALID_TUNING', 'MEMORY')
  if (intent.mmproj && (!finite(intent.projectorBytes) || !finite(intent.visionActivationBytes))) return refuse('VISION_MEMORY_ESTIMATE_REQUIRED')
  if (intent.draftModel && (!finite(intent.draftBytes) || !intent.draftCompatible)) return refuse('DRAFT_COMPATIBILITY_OR_MEMORY_UNKNOWN')
  const noKvOffload = intent.noKvOffload ?? !selected.length
  const kvPerToken = layers * kvHeads * (keyDim * kvBytes[kType] + valDim * kvBytes[vType]) * 1.08
  function estimate(ngl, cpuExpertLayers, ctx) {
    let weightGpu = ngl ? fixed + perLayer.slice(layers - ngl).reduce((s, n) => s + n, 0) : 0
    const offloadedExperts = experts.filter(t => Number(/^blk\.(\d+)/.exec(t.name)[1]) < cpuExpertLayers && Number(/^blk\.(\d+)/.exec(t.name)[1]) >= layers - ngl)
    weightGpu -= offloadedExperts.reduce((s, t) => s + t.size, 0)
    const kv = Math.ceil(ctx * slots * kvPerToken)
    const gpu = weightGpu + (selected.length ? scratch + extra : 0) + (noKvOffload ? 0 : kv)
    const host = modelBytes - weightGpu + 512 * MiB + (!selected.length ? scratch + extra : 0) + (noKvOffload ? kv : 0)
    // Unified memory has exactly one budget. Do not sum fictitious CPU+GPU RAM.
    const fits = unified && selected.length ? gpu + host <= Math.min(hostBudget, gpuBudget) : host <= hostBudget && gpu <= gpuBudget
    // Proportional split with a per-device scratch reserve, checked independently.
    const each = budgets.map(b => gpuBudget ? gpu * b / gpuBudget : 0)
    return { gpu, host, each, fits: fits && each.every((n, i) => n <= budgets[i]), offloadedExperts, kv }
  }
  const initialContext = context
  // Probe smaller contexts for retry suggestions, but only defaults may accept them.
  const contexts = [context, ...[4096, 2048, 1024, 512, 256, 128].filter(n => n < context)]
  function budgetDiagnostics(result) {
    const availableBytes = Math.min(available, ram.limitBytes ?? available)
    if (unified && selected.length) return { requiredBytes: Math.ceil(reserve + result.host + result.gpu), availableBytes: Math.min(availableBytes, reserve + gpuBudget) }
    if (result.gpu - gpuBudget > Math.max(0, result.host - hostBudget)) return { requiredBytes: Math.ceil(result.gpu), availableBytes: Math.floor(gpuBudget) }
    return { requiredBytes: Math.ceil(reserve + result.host), availableBytes }
  }
  const deficit = result => unified && selected.length
    ? Math.max(0, result.host + result.gpu - Math.min(hostBudget, gpuBudget))
    : Math.max(0, result.host - hostBudget) + Math.max(0, result.gpu - gpuBudget)
  let chosen = null, requestedEstimate = null, minimumEstimate = null
  for (const candidateContext of contexts) {
    let closest = null
    const maxLayers = selected.length ? layers : 0
    // Preserve intended context first, then maximize GPU layers; moving experts
    // never changes expert_used_count or the model's weights.
    for (let ngl = maxLayers; ngl >= 0 && !chosen; ngl--) {
      for (const cpuExperts of isMoe && experts.length && ngl ? [0, ...Array.from({ length: layers }, (_, i) => i + 1)] : [0]) {
        const result = estimate(ngl, cpuExperts, candidateContext)
        if (!closest || deficit(result) < deficit(closest)) closest = result
        if (result.fits) { chosen = { ...result, ngl, cpuExperts, context: candidateContext }; break }
      }
    }
    requestedEstimate ??= closest
    minimumEstimate = closest
    if (chosen) break
  }
  if (!chosen || (explicitContext && chosen.context !== initialContext)) {
    const diagnostics = { ...budgetDiagnostics(explicitContext ? requestedEstimate : minimumEstimate), suggestedContext: chosen?.context ?? null }
    explanation.push(chosen ? 'Requested context exceeds the available memory budget; retry with the suggested context' : 'Model weights, runtime overhead and minimum context exceed the available memory budget')
    return { ...refuse('MEMORY_BUDGET', { ...memoryBudget, minimumContext: 128, requiredBytes: diagnostics.requiredBytes, suggestedContext: diagnostics.suggestedContext }), diagnostics }
  }
  context = chosen.context
  if (context < initialContext) warnings.push({ code: 'CONTEXT_AUTO_REDUCED', requestedContext, context, ...budgetDiagnostics(requestedEstimate) })
  if (initialContext !== requestedContext) warnings.push('CONTEXT_CLAMPED; original user request retained')
  if (intent.mlock && chosen.host > hostBudget * 0.6) return refuse('MLOCK_WOULD_PRESSURE_FOREGROUND_MEMORY')
  const argv = ['-m', intent.modelPath ?? '', '-ngl', String(chosen.ngl), '-c', String(context * slots), '-b', String(batch), '-ub', String(ubatch), '-fa', fa, '-ctk', kType, '-ctv', vType, '--parallel', String(slots)]
  if (selected.length > 1 && chosen.ngl) argv.push('--split-mode', 'layer', '--tensor-split', budgets.map(n => (n / gpuBudget).toFixed(6)).join(','))
  let patterns = []
  const flushPatterns = () => { if (patterns.length) argv.push('-ot', `^(?:${patterns.join('|')})$=CPU`); patterns = [] }
  for (const t of chosen.offloadedExperts) {
    if (patterns.join('|').length + t.name.length > 4000) flushPatterns()
    patterns.push(escape(t.name))
  }
  flushPatterns()
  if (noKvOffload) argv.push('--no-kv-offload')
  if (intent.mmproj) argv.push('--mmproj', intent.mmproj)
  if (intent.noMmap || intent.mlock) {
    if (build.loadMode) argv.push('--load-mode', intent.mlock ? (intent.noMmap ? 'mlock' : 'mmap+mlock') : 'none')
    else if (build.legacyMmapFlags) { if (intent.mlock) argv.push('--mlock'); if (intent.noMmap) argv.push('--no-mmap') }
    else return refuse('MEMORY_LOCK_FLAG_NOT_VERIFIED_FOR_BUILD')
  }
  if (intent.draftModel) {
    if (!build.specType) return refuse('SPECULATION_FLAG_NOT_VERIFIED_FOR_BUILD')
    argv.push('--spec-type', 'draft-simple', '--spec-draft-model', intent.draftModel)
  } else if (intent.lookupNgram) {
    if (build.specType) argv.push('--spec-type', 'ngram-simple')
    else if (build.lookupNgram) argv.push('--lookup-ngram', String(intent.lookupNgram))
    else return refuse('NGRAM_FLAG_NOT_VERIFIED_FOR_BUILD')
  }
  if (intent.jinja !== false) argv.push('--jinja')
  if (intent.promptCache && build.cachePrompt) argv.push('--cache-prompt')
  if (intent.token !== undefined && (typeof intent.token !== 'string' || !/^[a-zA-Z0-9_-]{32,128}$/.test(intent.token))) throw codeError('LLM_INVALID_TUNING', 'SESSION_TOKEN')
  if (intent.port !== undefined && !integer(intent.port, 1, 65535)) throw codeError('LLM_INVALID_TUNING', 'PORT')
  if (intent.token) argv.push('--api-key', intent.token)
  argv.push('--host', '127.0.0.1', '--port', String(intent.port ?? 0))
  explanation.push(`${chosen.ngl}/${layers} layers offloaded; ${chosen.cpuExperts} first-layer expert groups on CPU`, `${context} tokens per slot × ${slots} slots; requested ${requestedContext}`, `${backend}; conservative tensor/KV/scratch estimates, not measured speed`)
  if (unified) explanation.push('Unified memory counted once across CPU/GPU')
  return { refused: false, argv, explanation, warnings, estimates: { vram: chosen.each.map((bytes, i) => ({ deviceId: selected[i].id ?? String(i), bytes: Math.ceil(bytes), budget: Math.floor(budgets[i]) })), ram: Math.ceil(chosen.host), totalUnified: unified ? Math.ceil(chosen.host + chosen.gpu) : null, kv: chosen.kv, confidence: hybrid ? 'low' : 'estimate', memoryBudget }, tier, resolved: { backend, gpuLayers: chosen.ngl, cpuExpertLayers: chosen.cpuExperts, context, requestedContext, slots, batch, ubatch, flashAttention: fa, cacheTypeK: kType, cacheTypeV: vType } }
}

export async function tuneLlamaServer(meta, ctx, intent, build, hardwareProvider) {
  const provider = ctx?.hardware?.snapshot?.bind(ctx.hardware) ?? hardwareProvider
  if (!provider) throw codeError('LH_NOT_READY', 'HARDWARE_PROVIDER_MISSING')
  return planLlamaServer(meta, await provider({ refresh: true }), intent, build)
}
