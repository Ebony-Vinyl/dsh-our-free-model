import childProcess from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'
import { WINDOWS_ADMINISTRATORS_SID, WINDOWS_SYSTEM_SID } from '../../windows-private-acl.mjs'

export const TEST_USER_SID = 'S-1-5-21-111111111-222222222-333333333-1000'
export const TEST_ADMINISTRATORS_SID = WINDOWS_ADMINISTRATORS_SID
export const TEST_SYSTEM_SID = WINDOWS_SYSTEM_SID
export const TEST_STRANGER_SID = 'S-1-5-21-999999999-888888888-777777777-1003'
export const allow = sid => ({ sid, type: 'Allow' })

export async function withWindowsAclStub({ member = true, acl }, callback) {
  const systemRoot = process.env.SystemRoot
  const originalExecFile = childProcess.execFile
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const state = { member, acl, calls: { whoami: [], icacls: [], powershell: [] } }
  const execute = async (file, args, options) => {
    const name = String(file).toLowerCase()
    if (name.endsWith('whoami.exe')) {
      state.calls.whoami.push([...args])
      if (args.includes('/user')) return { stdout: `"user","${TEST_USER_SID}"\n`, stderr: '' }
      if (args.includes('/groups')) {
        return { stdout: state.member
          ? `"BUILTIN\\Administrators","Alias","${TEST_ADMINISTRATORS_SID}","Enabled group"\n`
          : `"BUILTIN\\Users","Alias","S-1-5-32-545","Enabled group"\n`, stderr: '' }
      }
      throw new Error('Unexpected whoami arguments')
    }
    if (name.endsWith('icacls.exe')) {
      state.calls.icacls.push(args)
      return { stdout: '', stderr: '' }
    }
    if (name.endsWith('powershell.exe')) {
      state.calls.powershell.push({ args, env: options?.env ?? {} })
      const acl = typeof state.acl === 'function' ? await state.acl(options?.env ?? {}) : state.acl
      return { stdout: JSON.stringify(acl), stderr: '' }
    }
    throw new Error(`Unexpected fixture command: ${file}`)
  }
  const stub = (file, args, options, completion) => {
    execute(file, args, options).then(value => completion(null, value.stdout, value.stderr), completion)
  }
  stub[promisify.custom] = execute
  try {
    // POSIX runners have no SystemRoot. Only the stub uses this synthetic path.
    process.env.SystemRoot = 'C:\\Windows'
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    childProcess.execFile = stub
    syncBuiltinESMExports()
    return await callback({
      state,
      async importFresh(url) {
        const target = url instanceof URL ? new URL(url.href) : new URL(url)
        target.searchParams.set('aclFixture', randomUUID())
        return import(target.href)
      },
    })
  } finally {
    if (systemRoot === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = systemRoot
    childProcess.execFile = originalExecFile
    syncBuiltinESMExports()
    Object.defineProperty(process, 'platform', platform)
  }
}
