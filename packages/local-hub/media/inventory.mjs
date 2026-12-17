import { isRecord } from '../contracts.mjs'
import { mediaFail } from './errors.mjs'

// Explicit public projection of live sidecar data. These IDs are advisory;
// catalog trust and complete component bindings still own model admission.
const maxRows = 512
const comfyInputs = [
  ['CheckpointLoaderSimple', 'ckpt_name', 'checkpoints'],
  ['UNETLoader', 'unet_name', 'diffusion_models'],
  ['CLIPLoader', 'clip_name', 'text_encoders'],
  ['DualCLIPLoader', 'clip_name1', 'text_encoders'],
  ['DualCLIPLoader', 'clip_name2', 'text_encoders'],
  ['VAELoader', 'vae_name', 'vae'],
  ['UpscaleModelLoader', 'model_name', 'upscale_models'],
]
function safeId(value) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 300
    && !/[\\:<>"|?*\u0000-\u001f\u007f]/.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..' && !/[. ]$/.test(part))
}
export function projectMediaInventory(engineId, value) {
  if (!isRecord(value)) mediaFail('ENGINE_INCOMPATIBLE')
  const rows = [], seen = new Set()
  function add(id, category) {
    if (rows.length >= maxRows || !safeId(id) || typeof category !== 'string' || !/^[a-z0-9_-]{1,60}$/.test(category)) return
    const key = `${category}/${id}`
    if (seen.has(key)) return
    seen.add(key); rows.push({ id, category, experimental: true })
  }
  if (engineId === 'sdcpp') {
    if (!Array.isArray(value.files)) mediaFail('ENGINE_INCOMPATIBLE')
    for (const file of value.files) {
      if (isRecord(file)) add(file.id, file.category)
      if (rows.length === maxRows) break
    }
  } else if (engineId === 'comfyui') {
    for (const [node, input, category] of comfyInputs) {
      const names = value[node]?.input?.required?.[input]?.[0]
      if (!Array.isArray(names)) continue
      for (const name of names) {
        add(name, category)
        if (rows.length === maxRows) break
      }
      if (rows.length === maxRows) break
    }
  } else mediaFail('INVALID_INPUT')
  // ID/category byte bounds also keep a full page below publicJson's DTO cap.
  return rows
}
