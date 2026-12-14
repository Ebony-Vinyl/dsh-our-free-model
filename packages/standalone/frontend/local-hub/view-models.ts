import type { HardwareView } from './types'
import type { HardwareDto, LocationDto } from './wire'
export function hardwareView(value?: HardwareDto, location?: LocationDto): HardwareView | undefined {
  if (!value) return
  const volumes = value.volumes.map(row => ({ id: row.id, label: row.id, freeBytes: row.availableBytes ?? row.freeBytes, writable: null, isSystem: value.os === 'win32' && row.id.toUpperCase() === 'C:' }))
  if (location) volumes.unshift({ id: location.location.id, label: location.location.label, freeBytes: location.location.availableBytes, writable: null, isSystem: false })
  return { collectedAt: value.timestamp, cpu: { label: value.cpu.model ?? '—', cores: value.cpu.physicalCores, threads: value.cpu.logicalCores }, ram: { totalBytes: value.ram.physicalBytes, availableBytes: value.ram.availableBytes },
    gpus: value.devices.map(row => ({ id: row.id, label: row.name ?? '—', memoryMode: row.unified === true ? 'shared' : row.unified === false ? 'dedicated' : 'unknown', totalBytes: row.unified === true ? null : row.dedicatedBytes, availableBytes: row.unified === true ? null : row.freeBytes, backends: row.backendCandidates })), locations: volumes }
}
