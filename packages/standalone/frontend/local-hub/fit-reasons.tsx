import { t } from '../i18n.mjs'
import type { FitReason } from '../../../local-hub/catalog/ui-dtos'

const reasonKeys: Record<FitReason, string> = {
  UNIFIED_MEMORY_SINGLE_BUDGET: 'lh.models.fitReason.unified',
  MOE_EXPERT_OFFLOAD_UNCALIBRATED: 'lh.models.fitReason.moe',
  GPU_FULL_OFFLOAD_DOES_NOT_FIT_CPU_ESTIMATE_USED: 'lh.models.fitReason.cpuFallback',
  MEMORY_ESTIMATE_UNCALIBRATED_4K_ONE_SLOT: 'lh.models.fitReason.estimate',
  ENGINE_LOAD_CHECK_REQUIRED: 'lh.models.fitReason.loadCheck',
  CONTEXT_EXCEEDS_MODEL_LIMIT: 'lh.models.fitReason.context',
  RAM_AVAILABLE_UNKNOWN: 'lh.models.fitReason.ramUnknown',
  INSUFFICIENT_AVAILABLE_RAM: 'lh.models.fitReason.ramLow',
  BELOW_CATALOG_RAM_PROFILE: 'lh.models.fitReason.ramProfile',
  DISK_AVAILABLE_UNKNOWN: 'lh.models.fitReason.diskUnknown',
  INSUFFICIENT_DISK_HEADROOM: 'lh.models.fitReason.diskLow',
  INSUFFICIENT_VRAM: 'lh.models.fitReason.vramLow',
}

export function FitReasons({ reasons }: { reasons: string[] }) {
  return <div className="lh-fit-reasons"><ul>{reasons.map((code, index) => <li key={index}>{t(Object.hasOwn(reasonKeys, code) ? reasonKeys[code as FitReason] : 'lh.models.fitReason.unknown')}</li>)}</ul>
    <details className="lh-fit-debug"><summary>{t('lh.models.fitDetails')}</summary><ul className="lh-code-list">{reasons.map((code, index) => <li key={index}><code>{code}</code></li>)}</ul></details>
  </div>
}
