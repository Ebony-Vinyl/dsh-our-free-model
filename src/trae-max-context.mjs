import fs from 'node:fs'
import path from 'node:path'

const truthyValues = new Set(['1', 'true', 'yes'])
const traeProviderIds = new Set(['trae-cn', 'trae-global'])

export function resolveTraeMaxContextHome(ctx, fallbackHome, env = process.env) {
  const stateDirectory = typeof env.DSH_CHANNEL_PACK_STATE_DIR === 'string'
    ? env.DSH_CHANNEL_PACK_STATE_DIR.trim()
    : ''
  if (stateDirectory !== '') return stateDirectory

  let profileHome
  try { profileHome = ctx?.get?.('profileContext')?.home } catch { /* use the configured DSH home */ }
  if (typeof profileHome === 'string' && profileHome !== '') return profileHome

  const configuredHome = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return configuredHome || fallbackHome
}

export function readTraeMaxContextPreference(home, env = process.env) {
  if (env.DSH_TRAE_MAX_MODE !== undefined) {
    return truthyValues.has(String(env.DSH_TRAE_MAX_MODE).trim().toLowerCase())
  }
  if (typeof home !== 'string' || home === '') return false

  try {
    const value = JSON.parse(fs.readFileSync(path.join(home, 'channel-pack', 'trae-max-context.json'), 'utf8'))
    return value?.on === true
  } catch {
    return false
  }
}

export function withTraeMaxContextPreference(candidate, readPreference, onModelPreference = () => {}) {
  const dispatch = candidate.dispatch.bind(candidate)
  return {
    ...candidate,
    async dispatch(input, context) {
      if (input?.packageId !== 'trae' || !traeProviderIds.has(input.providerId)) return dispatch(input, context)

      const method = input.method
      if (method !== 'models.list' && method !== 'models.refresh' && method !== 'request.execute') {
        return dispatch(input, context)
      }

      const traeMaxContext = await readPreference(method) === true

      if (method === 'request.execute') {
        const request = input.params?.request
        if (!request || typeof request !== 'object' || Array.isArray(request)) return dispatch(input, context)
        return dispatch({
          ...input,
          params: {
            ...input.params,
            request: {
              ...request,
              extensions: { ...request.extensions, traeMaxContext },
            },
          },
        }, context)
      }

      const result = await dispatch({
        ...input,
        params: {
          ...input.params,
          extensions: { ...input.params?.extensions, traeMaxContext },
        },
      }, context)
      onModelPreference(traeMaxContext)
      return result
    },
  }
}
