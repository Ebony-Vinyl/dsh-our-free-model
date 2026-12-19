import { mediaFail } from '../../media/errors.mjs'

export const MEDIA_DESCRIPTORS = Object.freeze([
  { id: 'sdcpp', kinds: ['image', 'video'], displayName: 'Light · stable-diffusion.cpp', codeLicense: 'MIT', distribution: 'download',
    platforms: [{ os: 'win32', arch: 'x64', backend: 'cpu' }, { os: 'win32', arch: 'x64', backend: 'vulkan' }, { os: 'win32', arch: 'x64', backend: 'cuda' }, { os: 'linux', arch: 'x64', backend: 'cuda' }] },
  { id: 'comfyui', kinds: ['image', 'video'], displayName: 'Pro · ComfyUI (external process)', codeLicense: 'GPL-3.0-only', distribution: 'external',
    platforms: [{ os: 'win32', arch: 'x64', backend: 'cuda' }] },
])
const sdVersion = 'master-1221-9e2415c'
const sdAsset = (backend, name, size, sha256) => ({
  id: `media/sdcpp/win32-x64-${backend}`, engineId: 'sdcpp', os: 'win32', arch: 'x64', backend,
  version: sdVersion, revision: '9e2415c1b05ae79ca0edea86c9c443e50426aaa8', format: 'zip', state: 'experimental',
  files: [{ name, size, sha256, url: [`https://github.com/leejet/stable-diffusion.cpp/releases/download/${sdVersion}/${name}`] }],
  executable: 'sd-server.exe', maxExtractedBytes: 4 * 1024 ** 3,
  compatibility: 'UNVERIFIED', evidenceSource: 'api.github.com release asset digest; no payload downloaded',
})
export const MEDIA_RELEASES = Object.freeze([
  sdAsset('cpu', 'sd-master-9e2415c-bin-win-cpu-x64.zip', 20597740, '26b0f5d6f8c3c76be01638011837bbcf0a5a6c60036287ce265f374f49bb649b'),
  sdAsset('vulkan', 'sd-master-9e2415c-bin-win-vulkan-x64.zip', 32625056, '3e4ae0485222a6e4a74cb2403a33340f69045a01f8e963db44ba76c6e9f55bbe'),
  sdAsset('cuda', 'sd-master-9e2415c-bin-win-cuda12-x64.zip', 441745528, 'd1113ee454c9f4304b27096e98c2b276bf3b3b69c7dcc504bd45512fb36e30ad'),
  { id: 'media/sdcpp/linux-x64-cuda', engineId: 'sdcpp', os: 'linux', arch: 'x64', backend: 'cuda', state: 'experimental', unavailableReason: 'ASSET_UNAVAILABLE', files: [] },
  { id: 'media/comfyui/win32-x64-cuda', engineId: 'comfyui', os: 'win32', arch: 'x64', backend: 'cuda', version: 'v0.48.0', format: '7z', state: 'experimental',
    // The filename and URL belong to the pinned third-party release asset. Keep both exact.
    files: [{ name: 'ComfyUI_windows_portable_nvidia_cu126.7z', size: 1940385665, sha256: '0b30c6538e235521bf38e0cf751c45fb4bc756a1e8aaae4e3115cfd8c7e50684', url: ['https://github.com/Comfy-Org/ComfyUI/releases/download/v0.48.0/ComfyUI_windows_portable_nvidia_cu126.7z'] }],
    executable: 'ComfyUI_windows_portable/python_embeded/python.exe', main: 'ComfyUI_windows_portable/ComfyUI/main.py', maxExtractedBytes: 12 * 1024 ** 3,
    compatibility: 'UNVERIFIED', evidenceSource: 'api.github.com release asset digest; no payload downloaded' },
])
export function releaseFor(id, platform = { os: process.platform, arch: process.arch }) {
  const entry = MEDIA_RELEASES.find(value => value.id === id)
  if (!entry || entry.unavailableReason || !entry.files.length) mediaFail('ASSET_UNAVAILABLE')
  if (entry.os !== platform.os || entry.arch !== platform.arch) mediaFail('ENGINE_INCOMPATIBLE')
  return structuredClone(entry)
}
