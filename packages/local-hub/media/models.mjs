// Research admission ledger; incomplete component manifests are NOT downloader entries.
// commercial_ok is structured here; shared ModelEntry.commercialOk remains null
// until every concrete weight/encoder/VAE artifact has a reviewed grant.
const row = (id, family, weights, commercial_ok, minVramGB, minRamGB, components, extra = {}) => ({
  id, family, state: 'experimental', evidence: { level: 'SOURCE' }, license: { code: 'MIT (sd.cpp) / GPL-3.0-only (external ComfyUI)', weights, commercial_ok, commercialOk: null },
  minVramGB, minRamGB, fitEvidence: 'UNVERIFIED estimate; not measured', components,
  installable: false, unavailableReason: 'COMPONENT_MANIFEST_INCOMPLETE', ...extra,
})
export const MEDIA_MODELS = Object.freeze([
  row('sd15', 'SD1.x', 'CreativeML-OpenRAIL-M (exact artifact grant unresolved)', 'unknown', 3, 8, ['checkpoint', 'vae'], { engineIds: ['sdcpp'], defaults: { width: 512, height: 512, steps: 20, cfg: 7 } }),
  row('sdxl-base-1.0', 'SDXL', 'CreativeML-Open-RAIL++-M', 'conditional', 7, 16, ['checkpoint'], {
    revision: '462165984030d82259a11f4367a4eed129e94a7b', engineIds: ['sdcpp', 'comfyui'], defaults: { width: 1024, height: 1024, steps: 20, cfg: 6 },
    artifact: { name: 'sd_xl_base_1.0.safetensors', size: 6938078334, sha256: '31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b' },
    licenseUrl: 'https://hf-mirror.com/stabilityai/stable-diffusion-xl-base-1.0/raw/462165984030d82259a11f4367a4eed129e94a7b/LICENSE.md',
  }),
  row('sd35-medium', 'SD3.5', 'Stability-AI-Community (exact grant pending)', 'unknown', 8, 24, ['mmdit', 'clip_l', 'clip_g', 't5xxl', 'vae'], { engineIds: ['sdcpp'] }),
  row('flux1-schnell', 'FLUX.1', 'Apache-2.0 transformer; encoder/VAE chain pending', 'yes', 6, 24, ['diffusion_model', 'clip_l', 't5xxl', 'vae'], {
    engineIds: ['sdcpp', 'comfyui'], defaults: { width: 768, height: 768, steps: 4, cfg: 1 },
    licenseUrl: 'https://github.com/black-forest-labs/flux/blob/802fb4713906133fcbd0d8dc5351620ca4773036/model_licenses/LICENSE-FLUX1-schnell',
  }),
  row('qwen-image', 'Qwen-Image', 'Apache-2.0; Qwen-VL encoder audit pending', 'yes', 12, 48, ['diffusion_model', 'qwen2.5-vl-7b', 'vae'], { engineIds: ['sdcpp'], recipeEvidence: 'SOURCE; no reviewed Comfy template in R4', licenseUrl: 'https://hf-mirror.com/Qwen/Qwen-Image/raw/75e0b4be04f60ec59a75f475837eced720f823b6/LICENSE' }),
  row('z-image-turbo', 'Z-Image', 'Apache-2.0; Qwen3 encoder/FLUX VAE chain pending', 'yes', 4, 24, ['diffusion_model', 'qwen3-4b', 'vae'], { engineIds: ['sdcpp'], recipeEvidence: 'SOURCE; no reviewed Comfy template in R4' }),
  row('wan21-t2v-1p3b', 'Wan2.1', 'Apache-2.0; UMT5 component audit pending', 'yes', 8, 24, ['diffusion_model', 'umt5xxl', 'wan21_vae'], {
    engineIds: ['sdcpp', 'comfyui'], defaults: { width: 512, height: 288, frames: 17, fps: 24, steps: 20, cfg: 6 },
    modelBytes: 14458518263, licenseUrl: 'https://hf-mirror.com/Wan-AI/Wan2.1-T2V-1.3B/raw/37ec512624d61f7aa208f7ea8140a131f93afc9a/LICENSE.txt',
  }),
  row('wan22-ti2v-5b', 'Wan2.2', 'Apache-2.0; UMT5 component audit pending', 'yes', 12, 32, ['diffusion_model', 'umt5xxl', 'wan22_vae'], {
    engineIds: ['sdcpp', 'comfyui'], defaults: { width: 512, height: 288, frames: 17, fps: 24, steps: 20, cfg: 5 },
    modelBytes: 22775459193, quantizedEncoderBytes: 15064205120,
  }),
  row('ltxv-2b-v095', 'LTX-Video', 'LTX v0.9.5 Open-RAIL-M; not the newer revenue-conditioned license', 'conditional', 5, 16, ['checkpoint', 't5xxl'], {
    engineIds: ['comfyui'], defaults: { width: 512, height: 288, frames: 25, fps: 24, steps: 20, cfg: 3 },
    licenseUrl: 'https://hf-mirror.com/Lightricks/LTX-Video/raw/8984fa25007f376c1a299016d0957a37a2f797bb/ltx-video-2b-v0.9.5.license.txt',
  }),
  row('realesrgan-x4', 'Real-ESRGAN', 'BSD-3-Clause code; exact weight grant pending', 'unknown', 1, 4, ['upscale_model'], { engineIds: ['comfyui'] }),
])
