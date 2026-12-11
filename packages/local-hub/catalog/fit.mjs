import { GiB } from '../hardware/index.mjs'
import { fail } from '../contracts.mjs'

/** Conservative planning estimate at 4K context/one slot, NOT engine admission. Bytes throughout. */
export function calculateFit(entry, hardware, { context = 4096, slots = 1, diskBytes = hardware.modelVolume?.availableBytes ?? null, multiGpu = false, moeOffload = false } = {}) {
  if (!Number.isSafeInteger(context) || context < 1 || !Number.isSafeInteger(slots) || slots < 1
    || (diskBytes !== null && (!Number.isFinite(diskBytes) || diskBytes < 0))) fail('LH_INVALID_INPUT')
  const reasons = [], weightBytes = entry.files.filter(file => file.role !== 'projector').reduce((sum, file) => sum + file.size, 0)
  const projectorBytes = entry.files.filter(file => file.role === 'projector').reduce((sum, file) => sum + file.size, 0)
  const disk = weightBytes + projectorBytes
  // Tensor dimensions and recurrent state are not known here; do not label this precise KV sizing.
  const working = Math.max(GiB / 2, disk * 0.12) * Math.max(1, context / 4096) * slots
  const hostAvailable = hardware.ram.availableBytes == null ? null : Math.max(0, hardware.ram.availableBytes - 2 * GiB)
  const unified = hardware.devices.some(row => row.unified === true)
  const discrete = hardware.devices.filter(row => row.unified === false && row.dedicatedBytes !== null)
  const budgets = discrete.map(row => Math.max(0, (row.freeBytes ?? row.budgetBytes ?? row.dedicatedBytes) - Math.max(GiB / 2, row.dedicatedBytes * 0.08)))
  const vramBudget = multiGpu ? budgets.reduce((sum, value) => sum + value, 0) : Math.max(0, ...budgets)
  const activeRatio = entry.activeParams && entry.params ? Math.min(1, entry.activeParams / entry.params) : 1
  let vram = 0, ram = disk + working, tier = 'cpu'
  if (unified) { tier = 'unified'; reasons.push('UNIFIED_MEMORY_SINGLE_BUDGET') }
  else if (vramBudget >= disk + working) { tier = multiGpu && discrete.length > 1 ? 'multi-gpu' : 'gpu'; vram = disk + working; ram = Math.max(2 * GiB, disk * 0.1) }
  else if (moeOffload && activeRatio < 1 && vramBudget > 0) {
    tier = 'moe-offload'; vram = Math.max(weightBytes * activeRatio, weightBytes * 0.15) + projectorBytes + working
    ram = disk + working // offloaded experts still occupy host memory; active parameters do not shrink the artifact.
    reasons.push('MOE_EXPERT_OFFLOAD_UNCALIBRATED')
  } else if (discrete.length) reasons.push('GPU_FULL_OFFLOAD_DOES_NOT_FIT_CPU_ESTIMATE_USED')
  reasons.push('MEMORY_ESTIMATE_UNCALIBRATED_4K_ONE_SLOT', 'ENGINE_LOAD_CHECK_REQUIRED')
  if (entry.ctxMax !== null && context > entry.ctxMax) reasons.push('CONTEXT_EXCEEDS_MODEL_LIMIT')
  if (hostAvailable === null) reasons.push('RAM_AVAILABLE_UNKNOWN')
  else if (ram > hostAvailable) reasons.push('INSUFFICIENT_AVAILABLE_RAM')
  if (entry.minRamGB !== null && hardware.ram.physicalBytes < entry.minRamGB * GiB) reasons.push('BELOW_CATALOG_RAM_PROFILE')
  if (diskBytes === null) reasons.push('DISK_AVAILABLE_UNKNOWN')
  else if (Math.ceil(disk * 1.2) > diskBytes) reasons.push('INSUFFICIENT_DISK_HEADROOM')
  if (tier === 'moe-offload' && vramBudget < vram) reasons.push('INSUFFICIENT_VRAM')
  const block = ['RAM_AVAILABLE_UNKNOWN', 'INSUFFICIENT_AVAILABLE_RAM', 'BELOW_CATALOG_RAM_PROFILE', 'DISK_AVAILABLE_UNKNOWN', 'INSUFFICIENT_DISK_HEADROOM', 'CONTEXT_EXCEEDS_MODEL_LIMIT', 'INSUFFICIENT_VRAM']
  return { fits: !reasons.some(reason => block.includes(reason)), tier, estimated: { vram: Math.ceil(vram), ram: Math.ceil(ram), disk }, reasons }
}
