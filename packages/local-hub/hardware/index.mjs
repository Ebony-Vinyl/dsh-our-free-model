import os from 'node:os'
import path from 'node:path'
import * as fs from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export const GiB = 1024 ** 3
const execute = promisify(execFile)
// Literal script: request/catalog data never enters command text. Read-only CIM.
export const WINDOWS_INVENTORY_SCRIPT = `
$ErrorActionPreference='Stop';[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$cpu=Get-CimInstance Win32_Processor | Select-Object NumberOfCores,NumberOfLogicalProcessors
$gpu=@(Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,PNPDeviceID)
$vol=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID,Size,FreeSpace,FileSystem)
$features=@{avx2=$null;avx512=$null;amx=$null;neon=$null}
try { Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class OfmCpuFeatures { [DllImport("kernel32.dll")] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool IsProcessorFeaturePresent(uint f); }';$features.avx2=[OfmCpuFeatures]::IsProcessorFeaturePresent(40);$features.avx512=[OfmCpuFeatures]::IsProcessorFeaturePresent(41);$features.neon=[OfmCpuFeatures]::IsProcessorFeaturePresent(19) } catch {}
@{cpu=@($cpu);gpus=$gpu;volumes=$vol;features=$features}|ConvertTo-Json -Depth 5 -Compress
`.trim()

const fixedEnv = platform => platform === 'win32'
  ? { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32;C:\\Windows', TEMP: os.tmpdir(), TMP: os.tmpdir() }
  : { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }
export async function runFixedProbe(executable, argv, { platform = process.platform } = {}) {
  try {
    const { stdout } = await execute(executable, argv, { shell: false, windowsHide: true, timeout: 6000,
      maxBuffer: 1024 * 1024, encoding: 'buffer', env: fixedEnv(platform) })
    const value = new TextDecoder('utf-8', { fatal: true }).decode(stdout).replace(/^\uFEFF/, '').trim()
    return { ok: true, value }
  } catch (error) {
    return { ok: false, reason: error.killed ? 'PROBE_TIMEOUT' : error.code === 'ENOENT' ? 'PROBE_UNAVAILABLE' : 'PROBE_FAILED' }
  }
}
const number = value => value !== null && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null
const label = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f]/g, '').slice(0, 160) : null
const featureNames = ['avx2', 'avx512', 'amx', 'neon']
const unknownFeatures = () => Object.fromEntries(featureNames.map(key => [key, null]))

export function parseDiscreteGpu(csv) {
  return csv.split(/\r?\n/).filter(Boolean).map((line, index) => {
    const parts = line.split(',').map(part => part.trim())
    if (parts.length !== 4) throw new Error('PROBE_FORMAT')
    const memory = number(parts[1])
    return { id: `discrete-gpu-${index}`, vendor: 'discrete-gpu', name: 'Discrete GPU', dedicatedBytes: memory === null ? null : memory * 1024 ** 2,
      sharedBytes: null, freeBytes: null, budgetBytes: null, driver: label(parts[2]),
      computeCapability: /^\d+\.\d+$/.test(parts[3]) ? parts[3] : null, unified: false,
      backendCandidates: ['cuda', 'vulkan'], source: 'gpu-inventory', confidence: memory === null ? 'partial' : 'reported', errors: memory === null ? ['VRAM_UNKNOWN'] : [] }
  })
}
export function classifyTiers(snapshot) {
  const discrete = snapshot.devices.filter(row => row.unified === false && row.dedicatedBytes !== null)
  const memory = Math.max(0, ...discrete.map(row => row.dedicatedBytes / GiB))
  const tiers = [memory <= 8 ? 'tier0' : memory < 16 ? 'tier1' : 'tier2']
  if (snapshot.ram.physicalBytes >= 32 * GiB && discrete.length) tiers.push('moe-offload')
  if (discrete.length > 1) tiers.push('multi-gpu')
  if (snapshot.os === 'darwin' && snapshot.arch === 'arm64') tiers.push('apple')
  return tiers
}
function windowsGpu(row, index) {
  const name = label(row.Name) ?? 'Unknown GPU', intel = /intel/i.test(name), amd = /amd|radeon/i.test(name), discrete = /\b(?:geforce|quadro|rtx|gtx|tesla)\b/i.test(name) || /VEN_10DE/i.test(String(row.PNPDeviceID ?? ''))
  const integrated = intel && /iris|uhd|hd graphics/i.test(name)
  // WMI AdapterRAM is uint32 and misleading for iGPUs. Deliberately never used.
  return { id: `display-${index}`, vendor: intel ? 'intel' : amd ? 'amd' : discrete ? 'discrete-gpu' : 'unknown', name: integrated ? 'Integrated GPU' : discrete ? 'Discrete GPU' : 'GPU',
    dedicatedBytes: null, sharedBytes: null, budgetBytes: null, freeBytes: null, driver: label(row.DriverVersion),
    computeCapability: null, unified: integrated ? true : null, backendCandidates: intel ? ['vulkan', 'sycl'] : amd || discrete ? ['vulkan'] : [],
    source: 'windows-cim', confidence: 'partial', errors: ['VRAM_UNKNOWN', ...(integrated ? ['SHARED_SYSTEM_MEMORY'] : [])] }
}

export function createHardwareService({ modelRoot, platform = process.platform, arch = process.arch, system = os,
  readFile = fs.readFile, readdir = fs.readdir, statfs = fs.statfs, probe = runFixedProbe, clock = Date.now, ttlMs = 15_000 } = {}) {
  let cached, cachedAt = 0, pending
  const read = async file => { try { return (await readFile(file, 'utf8')).trim() } catch { return null } }
  const run = async (file, argv) => { try { return await probe(file, argv, { platform }) } catch { return { ok: false, reason: 'PROBE_FAILED' } } }
  async function collect() {
    const errors = [], warnings = [], cpus = system.cpus(), physicalBytes = system.totalmem()
    const cpu = { model: label(cpus[0]?.model), logicalCores: cpus.length || null, physicalCores: null,
      features: unknownFeatures(), osEnabledFeatures: unknownFeatures(), source: 'node-os', errors: [] }
    const ram = { physicalBytes, availableBytes: system.freemem(), limitBytes: null, source: 'node-os' }
    const devices = [], volumes = []
    // External executable path. The vendor-defined file name is part of the OS installation.
    const gpuTool = platform === 'win32' ? 'C:\\Windows\\System32\\nvidia-smi.exe' : '/usr/bin/nvidia-smi'
    const inventory = await run(gpuTool, ['--query-gpu=name,memory.total,driver_version,compute_cap', '--format=csv,noheader,nounits'])
    if (inventory.ok) { try { devices.push(...parseDiscreteGpu(inventory.value)) } catch { errors.push({ probe: 'discrete-gpu', reason: 'PROBE_FORMAT' }) } }
    else errors.push({ probe: 'discrete-gpu', reason: inventory.reason })
    if (platform === 'win32') {
      const win = await run('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_INVENTORY_SCRIPT])
      if (win.ok) {
        try {
          const data = JSON.parse(win.value)
          cpu.physicalCores = (Array.isArray(data.cpu) ? data.cpu : []).reduce((sum, row) => sum + (number(row.NumberOfCores) ?? 0), 0) || null
          for (const key of featureNames) if (typeof data.features?.[key] === 'boolean') cpu.features[key] = cpu.osEnabledFeatures[key] = data.features[key]
          for (const [index, row] of (Array.isArray(data.gpus) ? data.gpus : []).entries()) {
            const gpu = windowsGpu(row, index)
            if (!(gpu.vendor === 'discrete-gpu' && devices.some(device => device.vendor === 'discrete-gpu'))) devices.push(gpu)
          }
          for (const row of data.volumes ?? []) if (/^[A-Z]:$/i.test(row.DeviceID)) volumes.push({ id: row.DeviceID, filesystem: label(row.FileSystem), totalBytes: number(row.Size), freeBytes: number(row.FreeSpace), availableBytes: number(row.FreeSpace), source: 'windows-cim' })
        } catch { errors.push({ probe: 'windows-inventory', reason: 'PROBE_FORMAT' }) }
      } else errors.push({ probe: 'windows-inventory', reason: win.reason })
    } else if (platform === 'linux') {
      const info = await read('/proc/cpuinfo'), flags = info?.match(/^(?:flags|Features)\s*:\s*(.*)$/m)?.[1]?.split(/\s+/)
      if (flags) for (const [key, names] of Object.entries({ avx2: ['avx2'], avx512: ['avx512f'], amx: ['amx_tile'], neon: ['asimd', 'neon'] })) cpu.features[key] = cpu.osEnabledFeatures[key] = names.some(name => flags.includes(name))
      else cpu.errors.push('CPU_FLAGS_UNKNOWN')
      // Linux AMX process permission/state is not established by /proc/cpuinfo.
      if (cpu.features.amx === true) { cpu.osEnabledFeatures.amx = null; cpu.errors.push('AMX_OS_PERMISSION_UNKNOWN') }
      const physical = info?.split(/\n\s*\n/).map(block => [block.match(/^physical id\s*:\s*(\d+)/m)?.[1], block.match(/^core id\s*:\s*(\d+)/m)?.[1]])
      if (physical?.length && physical.every(row => row.every(value => value !== undefined))) cpu.physicalCores = new Set(physical.map(row => row.join(':'))).size
      const mem = await read('/proc/meminfo'), available = mem?.match(/^MemAvailable:\s*(\d+) kB/m)
      if (available) ram.availableBytes = Number(available[1]) * 1024
      const max = await read('/sys/fs/cgroup/memory.max'), current = await read('/sys/fs/cgroup/memory.current')
      if (max && /^\d+$/.test(max) && number(max) < ram.physicalBytes) {
        ram.limitBytes = number(max); ram.availableBytes = Math.min(ram.availableBytes, Math.max(0, number(max) - (number(current) ?? number(max))))
      }
      let cards = []
      try { cards = (await readdir('/sys/class/drm')).filter(name => /^card\d+$/.test(name)) } catch { errors.push({ probe: 'drm', reason: 'PROBE_UNAVAILABLE' }) }
      for (const card of cards) {
        const base = `/sys/class/drm/${card}/device`, vendorId = await read(`${base}/vendor`), vram = number(await read(`${base}/mem_info_vram_total`))
        const vendor = vendorId === '0x1002' ? 'amd' : vendorId === '0x8086' ? 'intel' : vendorId === '0x10de' ? 'discrete-gpu' : 'unknown'
        if (vendor === 'discrete-gpu' && devices.some(row => row.vendor === 'discrete-gpu')) continue
        devices.push({ id: card, vendor, name: 'GPU', dedicatedBytes: vram,
          sharedBytes: null, budgetBytes: null, freeBytes: null, driver: label(await read(`${base}/driver/module/version`)), computeCapability: null,
          unified: null, backendCandidates: vendor === 'amd' ? ['vulkan', 'rocm'] : vendor === 'intel' ? ['vulkan', 'sycl'] : ['vulkan'],
          source: 'linux-drm', confidence: 'partial', errors: [...(vram === null ? ['VRAM_UNKNOWN'] : []), 'UNIFIED_MEMORY_STATUS_UNKNOWN'] })
      }
    } else if (platform === 'darwin') {
      const features = await run('/usr/sbin/sysctl', ['-n', 'machdep.cpu.features', 'machdep.cpu.leaf7_features'])
      if (features.ok) {
        for (const [key, pattern] of Object.entries({ avx2: /AVX2/i, avx512: /AVX512F/i, amx: /AMX/i, neon: /NEON|ASIMD/i })) cpu.features[key] = pattern.test(features.value)
      } else cpu.errors.push('CPU_FLAGS_UNKNOWN')
      if (arch === 'arm64') {
        const neon = await run('/usr/sbin/sysctl', ['-n', 'hw.optional.neon'])
        if (neon.ok && /^[01]$/.test(neon.value)) cpu.features.neon = cpu.osEnabledFeatures.neon = neon.value === '1'
      }
      const cores = await run('/usr/sbin/sysctl', ['-n', 'hw.physicalcpu'])
      if (cores.ok) cpu.physicalCores = number(cores.value)
      const apple = await run('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'])
      if (apple.ok) {
        try { for (const [index, row] of (JSON.parse(apple.value).SPDisplaysDataType ?? []).entries()) {
          const unified = arch === 'arm64', vram = String(row.spdisplays_vram ?? '').match(/^(\d+(?:\.\d+)?)\s*GB/i)
          devices.push({ id: `metal-${index}`, vendor: unified ? 'apple' : /intel/i.test(row.sppci_model ?? '') ? 'intel' : 'unknown', name: 'GPU',
            dedicatedBytes: unified ? null : vram ? Number(vram[1]) * GiB : null, sharedBytes: null, budgetBytes: null, freeBytes: null, driver: null,
            computeCapability: null, unified, backendCandidates: ['metal'], source: 'system-profiler', confidence: 'partial', errors: ['GPU_BUDGET_UNKNOWN'] })
        } } catch { errors.push({ probe: 'apple-gpu', reason: 'PROBE_FORMAT' }) }
      } else errors.push({ probe: 'apple-gpu', reason: apple.reason })
    }
    cpu.errors.push(...featureNames.filter(key => cpu.features[key] === null).map(key => `${key.toUpperCase()}_UNKNOWN`))
    let modelVolume = null
    if (modelRoot) {
      let target = path.resolve(modelRoot)
      for (;;) {
        try {
          const disk = await statfs(target), root = path.parse(target).root
          modelVolume = { id: 'model-root', filesystem: null, totalBytes: Number(disk.blocks) * Number(disk.bsize), freeBytes: Number(disk.bfree) * Number(disk.bsize), availableBytes: Number(disk.bavail) * Number(disk.bsize), source: 'statfs' }
          if (modelVolume.availableBytes < 20 * GiB) warnings.push('MODEL_ROOT_BELOW_20_GIB')
          if (!volumes.some(row => row.id.toLowerCase() === root.replace(/[\\/]$/, '').toLowerCase())) volumes.push(modelVolume)
          break
        } catch (error) {
          const parent = path.dirname(target)
          if (error.code !== 'ENOENT' || parent === target) { errors.push({ probe: 'model-disk', reason: 'DISK_UNKNOWN' }); break }
          target = parent
        }
      }
    }
    const snapshot = { schemaVersion: 1, timestamp: new Date(clock()).toISOString(), os: platform, arch, cpu, ram, devices, volumes, modelVolume, warnings, errors }
    snapshot.tiers = classifyTiers(snapshot)
    return snapshot
  }
  const snapshot = async ({ refresh = false } = {}) => {
    if (!refresh && cached && clock() - cachedAt < ttlMs) return structuredClone(cached)
    pending ??= collect().then(value => { cached = value; cachedAt = clock(); return value }).finally(() => { pending = null })
    return structuredClone(await pending)
  }
  return Object.freeze({ snapshot, refresh: () => snapshot({ refresh: true }) })
}
