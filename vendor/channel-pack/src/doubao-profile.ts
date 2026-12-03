/**
 * 豆包浏览器登录的 profile 目录规划。
 *
 * ## 为什么不能再用全局 `~/.dsh/doubao-browser`
 *
 * 渠道包同时运行在桌面插件和独立服务里；独立服务按 `dataDir` 一实例一 worker，
 * 宿主 profile 也各有自己的 home。把登录 profile 固定到用户级 `~/.dsh` 会让
 * 两个实例共用同一份 Cookie 库：A 实例登录的账号会在 B 实例的登录页里直接
 * 呈现为已登录，`Storage.getCookies` 读到的是 A 的 Cookie，最终把 A 的凭据
 * 写进 B 的账号条目。这是评审明确指出的凭据串用问题。
 *
 * ## 为什么还要按凭据 ref 再分一层
 *
 * 同一实例可以添加多个豆包账号。若共用一个 profile，先登录的账号会让后一次
 * “添加账号”直接命中旧 Cookie，根本不会出现二维码；旧 Cookie 失效时也会把
 * 过期凭据当成新登录结果。按 ref 分目录后，新账号的 ref 是新的，必然得到
 * 干净 profile；已有账号重新登录则只复用自己那份 profile。
 *
 * @module doubao-profile
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'

/** 登录 profile 根目录名（位于 Channel Pack 的实例 home 下）。 */
export const DOUBAO_PROFILE_DIR_NAME = 'doubao-browser'

/**
 * 把凭据 ref 变成稳定、跨平台安全的目录名。
 *
 * 保留一段可读前缀便于排查，再拼 ref 的短哈希避免碰撞；不用完整 ref 是因为
 * ref 可能较长，且未来可能允许用户自定义包含路径分隔符的名字。
 */
export function doubaoProfileKey(refName: string): string {
  const ref = refName.trim()
  const readable = ref.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-_.]+|[-_.]+$/g, '').slice(0, 32)
  const digest = createHash('sha256').update(ref).digest('hex').slice(0, 12)
  return readable === '' ? digest : `${readable}-${digest}`
}

/**
 * 计算某个实例、某个凭据 ref 独占的浏览器 profile 目录。
 *
 * `home` 必须来自 `resolveChannelPackHome(ctx)` —— 它和账号池 `state.json`
 * 用同一个实例目录；`profileRoot` 只用于单测注入，生产调用方不要传。
 */
export function doubaoProfileDir(home: string, refName: string, profileRoot?: string): string {
  const root = (profileRoot ?? join(home, DOUBAO_PROFILE_DIR_NAME)).trim()
  if (root === '') throw new Error('豆包登录 profile 目录不能为空')
  return join(root, doubaoProfileKey(refName))
}
