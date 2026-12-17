export function resolveProductionMode({ nativeCandidate, env = {} } = {}) {
  const enabled = nativeCandidate === 'auto' || (nativeCandidate === undefined && env.OFM_NATIVE_PRODUCTION === '1')
  const candidateOptions = env.OFM_EXTENSIONS_ROOT
    ? { extensionsRoot: env.OFM_EXTENSIONS_ROOT }
    : env.OFM_NATIVE_BUNDLE_ROOT ? { bundleRoot: env.OFM_NATIVE_BUNDLE_ROOT } : {}
  return { enabled, candidateOptions }
}
