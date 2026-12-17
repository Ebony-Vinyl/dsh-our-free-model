import test from 'node:test'
import assert from 'node:assert/strict'
import { createHardwareService, parseDiscreteGpu, classifyTiers, GiB, WINDOWS_INVENTORY_SCRIPT } from './index.mjs'

const system = { cpus: () => Array.from({ length: 8 }, () => ({ model: 'Fixture CPU' })), totalmem: () => 16 * GiB, freemem: () => 8 * GiB }
const disk = async () => ({ blocks: 100, bfree: 10, bavail: 9, bsize: GiB })
const unavailable = async () => ({ ok: false, reason: 'PROBE_UNAVAILABLE' })
test('all optional probes fail safely, disk warning, cache and refresh', async () => {
  let calls = 0
  const hardware = createHardwareService({ platform: 'win32', system, modelRoot: process.cwd(), statfs: disk, probe: async () => { calls++; throw new Error('sensitive error') } })
  const first = await hardware.snapshot()
  assert.equal(first.cpu.features.avx2, null)
  assert.deepEqual(first.devices, [])
  assert.deepEqual(first.warnings, ['MODEL_ROOT_BELOW_20_GIB'])
  assert.equal(first.errors.length, 2)
  await hardware.snapshot(); assert.equal(calls, 2)
  await hardware.refresh(); assert.equal(calls, 4)
})
test('Discrete GPU memory in MiB and nonnumeric memory remains unknown', () => {
  const [gpu] = parseDiscreteGpu('Fixture T4, 16384, 580.95, 7.5')
  assert.equal(gpu.dedicatedBytes, 16 * GiB)
  assert.equal(gpu.computeCapability, '7.5')
  assert.deepEqual([gpu.vendor, gpu.id, gpu.name, gpu.source], ['discrete-gpu', 'discrete-gpu-0', 'Discrete GPU', 'gpu-inventory'])
  assert.ok(!JSON.stringify(gpu).includes('Fixture'))
  assert.equal(parseDiscreteGpu('GPU, [N/A], 1, N/A')[0].dedicatedBytes, null)
})
test('Intel shared memory is not counted as dedicated VRAM; fixed scripts only', async () => {
  const hardware = createHardwareService({ platform: 'win32', system, probe: async (file, argv) => {
    if (file.endsWith('-smi.exe')) return unavailable()
    assert.equal(argv.at(-1), WINDOWS_INVENTORY_SCRIPT)
    return { ok: true, value: JSON.stringify({ cpu: [{ NumberOfCores: 4 }], gpus: [{ Name: 'Intel Iris Xe', AdapterRAM: 4294967295 }], features: { avx2: true }, volumes: [] }) }
  } })
  const snapshot = await hardware.snapshot()
  assert.equal(snapshot.devices[0].dedicatedBytes, null)
  assert.equal(snapshot.devices[0].unified, true)
  assert.equal(snapshot.cpu.physicalCores, 4)
  assert.equal(snapshot.cpu.features.avx2, true)
  assert.deepEqual(snapshot.tiers, ['tier0'])
})
test('Linux flags, cgroup memory limit and AMD DRM', async () => {
  const files = { '/proc/cpuinfo': 'flags : avx2 avx512f amx_tile\nphysical id : 0\ncore id : 0', '/proc/meminfo': 'MemAvailable: 8388608 kB',
    '/sys/fs/cgroup/memory.max': String(4 * GiB), '/sys/fs/cgroup/memory.current': String(GiB),
    '/sys/class/drm/card0/device/vendor': '0x1002', '/sys/class/drm/card0/device/mem_info_vram_total': String(12 * GiB) }
  const hardware = createHardwareService({ platform: 'linux', system, probe: unavailable, readFile: async file => { if (!(file in files)) throw new Error(); return files[file] }, readdir: async () => ['card0', 'card0-DP-1'] })
  const row = await hardware.snapshot()
  assert.equal(row.ram.availableBytes, 3 * GiB)
  assert.equal(row.cpu.features.avx512, true)
  assert.equal(row.devices[0].dedicatedBytes, 12 * GiB)
  // DRM confirms a memory counter, not unified-memory status or backend support.
  assert.equal(row.devices[0].unified, null)
})
test('Apple shared memory is reported once and profiler omits serial identifiers', async () => {
  const hardware = createHardwareService({ platform: 'darwin', arch: 'arm64', system, probe: async (file, argv) => {
    if (file.includes('system_profiler')) return { ok: true, value: JSON.stringify({ SPDisplaysDataType: [{ sppci_model: 'Apple M4', spdisplays_vram: '16 GB', serial_number: 'never-expose' }] }) }
    if (argv.includes('hw.optional.neon')) return { ok: true, value: '1' }
    return unavailable()
  } })
  const row = await hardware.snapshot()
  assert.equal(row.devices[0].dedicatedBytes, null)
  assert.equal(row.devices[0].unified, true)
  assert.equal(row.cpu.features.neon, true)
  assert.ok(!JSON.stringify(row).includes('never-expose'))
})
test('multi GPU and MoE tiers depend on discrete inventory', () => {
  assert.deepEqual(classifyTiers({ os: 'linux', arch: 'x64', ram: { physicalBytes: 64 * GiB }, devices: [0, 1].map(() => ({ unified: false, dedicatedBytes: 16 * GiB })) }), ['tier2', 'moe-offload', 'multi-gpu'])
})
