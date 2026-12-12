export const CPU_OFFLINE_LATENCY = Object.freeze({
  class: 'cpu-offline', firstChunkBudgetMs: 20000, browserStreaming: false,
  playback: 'buffered-wav', coldStart: true,
  warning: { zh: 'CPU 离线冷启动：实测首段音频约需 12–14 秒，生成完成后播放。', en: 'CPU offline cold start: first audio measured at 12–14 seconds; playback starts after generation.' },
})
export const GPU_LATENCY = Object.freeze({ class: 'gpu', firstChunkBudgetMs: 3000, browserStreaming: true, playback: 'sentence-buffered-pcm', coldStart: false })
export const CLOUD_LATENCY = Object.freeze({ class: 'cloud', firstChunkBudgetMs: 3000, browserStreaming: true, playback: 'sentence-buffered-pcm', coldStart: false })
