import { createHash } from 'node:crypto'
import { hfHost, hfUrl, validateToken } from '../market/hf.mjs'
import { filePath } from '../market/normalize.mjs'
import { reject } from './transport.mjs'

// Upstream SHA-256 authenticates no catalog membership. Unknown non-LFS hashes
// receive a deterministic staging key only, then move to their computed digest.
export function validateExternalFiles(files, token) {
  if (!Array.isArray(files) || !files.length || files.length > 128) reject('DL_INVALID_INPUT')
  if (token) { try { validateToken(token) } catch { reject('DL_INVALID_INPUT') } }
  const result = files.map(file => {
    try {
      filePath(file.name)
      if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > 1024 ** 4 || !(file.sha256 === null || /^[a-f0-9]{64}$/.test(file.sha256)) || file.isLfs === true && file.sha256 === null
        || !Array.isArray(file.urls) || !file.urls.length || file.urls.length > 2 || !Array.isArray(file.redirectHosts) || file.redirectHosts.length > 32
        || file.redirectHosts.some(host => typeof host !== 'string' || !hfHost(host))) reject('DL_INVALID_INPUT')
      const urls = file.urls.map(url => {
        const target = hfUrl(url)
        if (!['hf-mirror.com', 'huggingface.co'].includes(target.hostname) || target.search) reject('DL_INVALID_INPUT')
        return target.href
      })
      const upstreamSha256 = file.sha256
      const staging = createHash('sha256').update(JSON.stringify({ external: true, urls, name: file.name, size: file.size })).digest('hex')
      return { name: file.name, size: file.size, sha256: upstreamSha256 ?? staging, upstreamSha256, urls, redirectHosts: [...file.redirectHosts], external: true,
        // Private and transient: never copied into journals, URLs or DTOs.
        ...(token ? { bearer: token } : {}) }
    } catch { reject('DL_INVALID_INPUT') }
  })
  if (new Set(result.map(file => file.name.toLowerCase())).size !== result.length) reject('DL_INVALID_INPUT')
  return result
}
