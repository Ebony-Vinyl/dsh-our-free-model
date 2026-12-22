export const WINDOWS_SYSTEM_SID = 'S-1-5-18'
export const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544'

function csvFields(line) {
  const fields = []
  let value = '', quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]
    if (character === '"') {
      if (quoted && line[index + 1] === '"') { value += '"'; index += 1 }
      else quoted = !quoted
    } else if (character === ',' && !quoted) {
      fields.push(value); value = ''
    } else value += character
  }
  fields.push(value)
  return quoted ? [] : fields
}

export function hasWindowsAdministratorGroup(stdout) {
  return typeof stdout === 'string' && stdout.split(/\r?\n/).some(line => {
    const fields = csvFields(line)
    return fields.length === 4 && fields[2].trim() === WINDOWS_ADMINISTRATORS_SID
  })
}

// Built-in Administrator can leave a directory or file owned by Administrators
// while the DACL names only the current user and SYSTEM. Accept that owner only
// when the current user is in the group; every ACE must still be an Allow for
// the current user or SYSTEM. Group ownership never grants group access.
export function isPrivateWindowsAcl(acl, currentSid, administrator = false) {
  const rules = acl?.rules
  if (typeof currentSid !== 'string' || !currentSid || !Array.isArray(rules) || rules.length === 0) return false
  const ownerIsUser = acl?.owner === currentSid
  const ownerIsAdministrators = acl?.owner === WINDOWS_ADMINISTRATORS_SID && administrator === true
  if (!ownerIsUser && !ownerIsAdministrators) return false
  const allowed = new Set([currentSid, WINDOWS_SYSTEM_SID])
  if (!rules.every(rule => rule?.type === 'Allow' && allowed.has(rule.sid))) return false
  return rules.some(rule => rule.sid === currentSid)
}

export function createWindowsAdministratorCheck({ execute, whoami, options }) {
  let pending
  async function lookup(signal) {
    signal?.throwIfAborted()
    const { stdout } = await execute(typeof whoami === 'function' ? whoami() : whoami,
      ['/groups', '/fo', 'csv', '/nh'], signal ? { ...options, signal } : options)
    signal?.throwIfAborted()
    return hasWindowsAdministratorGroup(stdout)
  }
  return signal => {
    // A cancellable caller owns its process. Never cancel a shared check or
    // let an aborted lookup determine membership for another caller.
    if (signal) return lookup(signal).catch(() => { signal.throwIfAborted(); return false })
    pending ??= lookup().catch(() => { pending = undefined; return false })
    return pending
  }
}
