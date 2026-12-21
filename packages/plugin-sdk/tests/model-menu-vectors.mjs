export const menuVectors = [
  { slug: 'fixture', context_window: 262144, max_context_window: 1048576, reasoning: true,
    default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'max' }],
    input_modalities: ['text', 'image'] },
  { slug: 'simple', supported_reasoning_levels: ['none', 'disabled', 'off'] },
  { slug: 'optional', supported_reasoning_levels: ['none', 'high'], default_reasoning_level: 'high' },
  { slug: 'always', supported_reasoning_levels: ['high'] },
]
