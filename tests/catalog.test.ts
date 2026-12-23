import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { TakoModel, TakoPricingModel, TakoPricingResponse } from '../src/catalog.ts'
import { buildCards, buildCatalog, contextFromTags, DEFAULT_REASONING_EFFORTS, isChatModel, parseTags, reasoningCapabilityReport, toModel } from '../src/catalog.ts'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/pricing-2026-10-25.json', import.meta.url), 'utf8')) as TakoPricingResponse
const data = fixture.data ?? []
const byId = (models: TakoModel[], id: string): TakoModel | undefined => models.find(model => model.id === id)

/** 55 cards − 10 non-chat (search, speech, image generation, jev) − 10 Claude-Code-only. */
const EXPECTED_CHAT_MODELS = 35

describe('fixture catalog', () => {
  const models = buildCatalog(data)
  const ids = models.map(model => model.id)

  it('keeps exactly the chat models', () => {
    expect(data).toHaveLength(55)
    expect(models).toHaveLength(EXPECTED_CHAT_MODELS)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('drops non-chat, jev and Claude-Code-only models', () => {
    const banned = [
      'web_search', 'speech_asr', 'speech_tts',
      'gpt-image-2', 'gpt-image-2.5-sunburst', 'gpt-image-2.5-flare',
      'gemini-3-pro-image', 'gemini-3.1-flash-image', 'grok-imagine-image-quality',
      'jev-latest',
    ]
    for (const id of banned) expect(ids).not.toContain(id)
    expect(ids.some(id => id.startsWith('jev-') || id.startsWith('gpt-image-'))).toBe(false)
    const claudeCodeOnly = data.filter(card => parseTags(card.tags).includes('仅Claude Code')).map(card => card.model_name)
    expect(claudeCodeOnly).toHaveLength(10)
    for (const id of claudeCodeOnly) expect(ids).not.toContain(id)
    // Claude models without the restriction tag stay.
    expect(ids).toContain('claude-haiku-4-5')
    expect(ids).toContain('claude-fable-5-1')
  })

  it('reads context windows from size tags', () => {
    expect(byId(models, 'deepseek-v4.1-flash')?.contextWindow).toBe(1_000_000)
    expect(byId(models, 'gpt-5.6')?.contextWindow).toBe(272_000)
    expect(byId(models, 'gpt-6-sol')?.contextWindow).toBe(272_000)
    expect(byId(models, 'hy3')?.contextWindow).toBe(256_000)
    expect(byId(models, 'claude-haiku-4-5')?.contextWindow).toBe(200_000)
  })

  it('corrects the gpt-6 family default to 272k', () => {
    for (const id of ['gpt-6-sol', 'gpt-6-astra', 'gpt-6-luna', 'gpt-6.1-sol'])
      expect(byId(models, id)?.contextWindow).toBe(272_000)
    // An explicit context_length still wins over the family default.
    expect(toModel({ model_name: 'gpt-6-sol', tags: '1.05M', context_length: 500_000 }).contextWindow).toBe(500_000)
    // Per-model user overrides win last.
    const overridden = buildCatalog(data, { overrides: { 'gpt-6-sol': { contextWindow: 128_000 } } })
    expect(byId(overridden, 'gpt-6-sol')?.contextWindow).toBe(128_000)
  })

  it('ignores a parameter-count tag', () => {
    const gemma = byId(models, 'gemma-4-31b-it')
    expect(gemma).toBeDefined()
    expect(gemma).not.toHaveProperty('contextWindow')
    expect(byId(models, 'tako-auto')).not.toHaveProperty('contextWindow')
    expect(byId(models, 'claude-fable-5-1')).not.toHaveProperty('contextWindow')
  })

  it('supports image input by default, regardless of a Vision tag', () => {
    expect(byId(models, 'deepseek-v4.1-flash')?.input).toEqual(['text', 'image'])
    expect(byId(models, 'gpt-5.6')?.input).toEqual(['text', 'image'])
    // No Vision tag on either card: the default still opens image input.
    expect(byId(models, 'deepseek-v4-pro')?.input).toEqual(['text', 'image'])
    expect(byId(models, 'hy3')?.input).toEqual(['text', 'image'])
  })

  it('attaches selectable reasoning levels to every chat model', () => {
    expect(models.length).toBeGreaterThan(0)
    for (const model of models) {
      expect(model.reasoningEfforts).toEqual(DEFAULT_REASONING_EFFORTS)
    }
  })

  it('sorts alphabetically without pins', () => {
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)))
  })

  it('keeps Claude-Code-only models on request', () => {
    const all = buildCatalog(data, { includeClaudeCodeOnly: true })
    expect(all).toHaveLength(EXPECTED_CHAT_MODELS + 10)
    expect(byId(all, 'claude-opus-5-5')?.contextWindow).toBe(1_000_000)
  })
})

describe('catalog options', () => {
  it('include keeps only matching globs', () => {
    const ids = buildCatalog(data, { include: ['gpt-*'] }).map(model => model.id)
    expect(ids.length).toBeGreaterThan(0)
    expect(ids.every(id => id.startsWith('gpt-'))).toBe(true)
    expect(ids).toContain('gpt-5.6')
  })

  it('exclude removes matching globs after include', () => {
    const ids = buildCatalog(data, { include: ['gpt-*'], exclude: ['gpt-6*'] }).map(model => model.id)
    expect(ids).toContain('gpt-5.6')
    expect(ids.some(id => id.startsWith('gpt-6'))).toBe(false)
  })

  it('treats glob metacharacters other than * literally', () => {
    const ids = buildCatalog(data, { include: ['gpt-5.6'] }).map(model => model.id)
    expect(ids).toEqual(['gpt-5.6'])
  })

  it('lists pinned ids first in the given order', () => {
    const ids = buildCatalog(data, { pinned: ['tako-auto', 'deepseek-v4.1-flash', 'not-listed'] }).map(model => model.id)
    expect(ids.slice(0, 2)).toEqual(['tako-auto', 'deepseek-v4.1-flash'])
    expect(ids).not.toContain('not-listed')
    const rest = ids.slice(2)
    expect(rest).toEqual([...rest].sort((a, b) => a.localeCompare(b)))
  })

  it('applies overrides last without changing the id', () => {
    const models = buildCatalog(data, {
      overrides: {
        'gemma-4-31b-it': { contextWindow: 262_144, maxTokens: 8_192 },
        'hy3': { input: ['text', 'image'], name: 'Hunyuan 3' },
      },
    })
    expect(byId(models, 'gemma-4-31b-it')).toMatchObject({ id: 'gemma-4-31b-it', contextWindow: 262_144, maxTokens: 8_192 })
    expect(byId(models, 'hy3')).toMatchObject({ id: 'hy3', name: 'Hunyuan 3', contextWindow: 256_000, input: ['text', 'image'] })
  })

  it('keeps the catalog input when an override leaves it unset', () => {
    const card: TakoPricingModel = { model_name: 'swe-2', tags: '262K,Vision', supported_endpoint_types: ['openai'] }
    const [named] = buildCatalog([card], { overrides: { 'swe-2': { reasoningEfforts: { medium: 'medium' } } } })
    expect(named).toMatchObject({ input: ['text', 'image'], reasoningEfforts: { medium: 'medium' } })
    const [explicit] = buildCatalog([card], { overrides: { 'swe-2': { input: ['text'] } } })
    expect(explicit?.input).toEqual(['text'])
  })

  it('deduplicates repeated ids', () => {
    const card: TakoPricingModel = { model_name: 'dup', tags: '1M', supported_endpoint_types: ['openai'] }
    expect(buildCatalog([card, { ...card, tags: '2M' }])).toEqual([{
      id: 'dup', name: 'dup', contextWindow: 1_000_000, input: ['text', 'image'], reasoningEfforts: DEFAULT_REASONING_EFFORTS,
    }])
  })
})

describe('declared reasoning levels', () => {
  it('uses the levels a card declares', () => {
    expect(toModel({ model_name: 'swe-2', reasoning_levels: ['medium', 'high', 'max'] }).reasoningEfforts)
      .toEqual({ medium: 'medium', high: 'high', max: 'max' })
    expect(toModel({ model_name: 'm', reasoning_levels: ['off', 'xhigh'] }).reasoningEfforts)
      .toEqual({ off: null, xhigh: 'xhigh' })
  })

  it('falls back to the legacy defaults when a card declares nothing usable', () => {
    expect(toModel({ model_name: 'm' }).reasoningEfforts).toEqual(DEFAULT_REASONING_EFFORTS)
    expect(toModel({ model_name: 'm', reasoning_levels: [] }).reasoningEfforts).toEqual(DEFAULT_REASONING_EFFORTS)
    expect(toModel({ model_name: 'm', reasoning_levels: ['ultra', 'medium', 'medium'] }).reasoningEfforts)
      .toEqual({ medium: 'medium' })
  })
})

describe('image input default', () => {
  it('defaults chat models to image input without any Vision metadata', () => {
    expect(toModel({ model_name: 'new-model' }).input).toEqual(['text', 'image'])
    expect(toModel({ model_name: 'new-model', tags: '1M,Reasoning' }).input).toEqual(['text', 'image'])
  })

  it('honors explicit text-only declarations in tags, case- and punctuation-insensitively', () => {
    for (const tags of ['TextOnly', 'text-only', 'NoVision', 'no vision', '纯文本', '1M,TextOnly'])
      expect(toModel({ model_name: 'm', tags }).input).toEqual(['text'])
  })

  it('honors explicit input_modalities declarations either way', () => {
    expect(toModel({ model_name: 'm', input_modalities: ['text'] }).input).toEqual(['text'])
    expect(toModel({ model_name: 'm', tags: 'TextOnly', input_modalities: ['text', 'image'] }).input).toEqual(['text', 'image'])
    expect(toModel({ model_name: 'm', input_modalities: ['text', 'audio'] }).input).toEqual(['text'])
    // An empty array carries no information and falls through to the default.
    expect(toModel({ model_name: 'm', input_modalities: [] }).input).toEqual(['text', 'image'])
  })

  it('keeps confirmed text-only models on text even without a negative tag', () => {
    // The directory publishes these with only a size tag and no Vision label.
    for (const id of ['glm-5.3', 'amazon-ergo']) {
      expect(toModel({ model_name: id, tags: '1M' }).input).toEqual(['text'])
      expect(toModel({ model_name: ` ${id} ` }).input).toEqual(['text'])
    }
    // A near-id that the directory does tag as multimodal stays on the default.
    expect(toModel({ model_name: 'glm-5.4', tags: '1M' }).input).toEqual(['text', 'image'])
    // A structured declaration that includes image still wins over the list.
    expect(toModel({ model_name: 'glm-5.3', tags: '1M', input_modalities: ['text', 'image'] }).input)
      .toEqual(['text', 'image'])
  })
})

describe('structured fields', () => {
  it('win over tags without forwarding directory max_output_tokens as a request cap', () => {
    const model = toModel({
      model_name: ' m ',
      tags: 'Vision,1M',
      context_length: 400_000,
      max_output_tokens: 64_000,
      input_modalities: ['text'],
    })
    expect(model).toEqual({
      id: 'm', name: 'm', contextWindow: 400_000, input: ['text'],
      reasoningEfforts: DEFAULT_REASONING_EFFORTS,
    })
    expect(model).not.toHaveProperty('maxTokens')
    expect(toModel({ model_name: 'v', input_modalities: ['text', 'image'] }).input).toEqual(['text', 'image'])
  })

  it('omits maxTokens for capped-context models with large max_output_tokens so DSH auto-compaction stays healthy', () => {
    const cards: TakoPricingModel[] = [
      { model_name: 'deepseek-v4.1-flash', tags: 'Vision,1M', supported_endpoint_types: ['openai'], context_window: 400_000, max_output_tokens: 384_000 },
      { model_name: 'deepseek-v4.1-flash-1214', tags: 'Vision,1M', supported_endpoint_types: ['openai'], context_window: 400_000, max_output_tokens: 384_000 },
      { model_name: 'gemini-4-carbon', tags: 'Reasoning,Vision,400K', supported_endpoint_types: ['openai'], context_window: 400_000, max_output_tokens: 262_144 },
      { model_name: 'minimax-m4', tags: 'Vision,1M', supported_endpoint_types: ['openai'], context_window: 400_000, max_output_tokens: 131_072 },
      { model_name: 'gemini-4-hydrogen', tags: 'Reasoning,Vision,600K', supported_endpoint_types: ['openai'], context_window: 600_000, max_output_tokens: 65_536 },
    ]
    const models = buildCatalog(cards)
    for (const model of models) {
      expect(model).not.toHaveProperty('maxTokens')
    }
    expect(byId(models, 'deepseek-v4.1-flash')?.contextWindow).toBe(400_000)
    expect(byId(models, 'gemini-4-carbon')?.contextWindow).toBe(400_000)
    expect(byId(models, 'gemini-4-hydrogen')?.contextWindow).toBe(600_000)

    // Explicit user overrides still apply a per-request maxTokens cap when requested.
    const overridden = buildCatalog(cards, {
      overrides: { 'deepseek-v4.1-flash': { maxTokens: 32_768 } },
    })
    expect(byId(overridden, 'deepseek-v4.1-flash')?.maxTokens).toBe(32_768)
    expect(byId(overridden, 'gemini-4-carbon')).not.toHaveProperty('maxTokens')
  })

  it('reads the context_window field the live directory publishes', () => {
    expect(toModel({ model_name: 'm', tags: '1M', context_window: 400_000 }).contextWindow).toBe(400_000)
    expect(toModel({ model_name: 'gpt-6-sol', tags: '1.05M', context_window: 450_000 }).contextWindow).toBe(450_000)
    // context_window wins over the legacy context_length spelling.
    expect(toModel({ model_name: 'm', context_window: 400_000, context_length: 500_000 }).contextWindow).toBe(400_000)
  })

  it('drops media generators whose endpoint types look chat-capable', () => {
    const openaiMedia = ['openai', 'openai-response']
    for (const [tags, id] of [
      ['Audio,Music,Flow', 'lyria-3.5'],
      ['Video,Audio,3-15s,Flow', 'omni-1.2-flash'],
      ['视频,文生视频,图生视频,1080p', 'grok-imagine-video-1.5'],
      ['Image,Vision,Flow', 'nano-banana-2.1'],
    ] as const) {
      expect(isChatModel({ model_name: id, tags, supported_endpoint_types: openaiMedia })).toBe(false)
    }
    // Multimodal chat models that only take audio or video as input survive.
    expect(isChatModel({ model_name: 'gemini-3.8-flash', tags: 'Reasoning,Vision,Audio,1M', supported_endpoint_types: openaiMedia })).toBe(true)
    expect(isChatModel({ model_name: 'mimo-v2.6-flash', tags: 'Vision,Audio,1M', supported_endpoint_types: openaiMedia })).toBe(true)
  })

  it('fall back to tags when invalid', () => {
    expect(toModel({ model_name: 'm', tags: '272K', context_length: 0 }).contextWindow).toBe(272_000)
    expect(toModel({ model_name: 'm', tags: '272K', context_length: 1.5 }).contextWindow).toBe(272_000)
  })

  it('kind decides chat-ness when present', () => {
    expect(isChatModel({ model_name: 'a', kind: 'chat', supported_endpoint_types: ['image-generation'] })).toBe(true)
    expect(isChatModel({ model_name: 'b', kind: 'image', supported_endpoint_types: ['openai'] })).toBe(false)
  })

  it('client_restriction decides restriction when present', () => {
    const card: TakoPricingModel = { model_name: 'c', kind: 'chat', tags: '仅Claude Code', client_restriction: null }
    expect(isChatModel(card)).toBe(true)
    expect(isChatModel({ ...card, tags: '', client_restriction: 'claude-code' })).toBe(false)
    expect(isChatModel({ ...card, tags: '', client_restriction: 'claude-code' }, { includeClaudeCodeOnly: true })).toBe(true)
  })

  it('requires the openai endpoint without kind', () => {
    expect(isChatModel({ model_name: 'x', supported_endpoint_types: ['anthropic'] })).toBe(false)
    expect(isChatModel({ model_name: 'jev-x', kind: 'chat' })).toBe(false)
    expect(isChatModel({ model_name: '   ', kind: 'chat' })).toBe(false)
  })
})

describe('reasoning capability evidence', () => {
  it('marks missing capability metadata unknown rather than confirming legacy defaults', () => {
    const cards: TakoPricingModel[] = ['a', 'b', 'disabled'].map(model_name => ({ model_name, kind: 'chat' }))
    expect(reasoningCapabilityReport(cards, { overrides: {
      a: { reasoningEfforts: { off: null, high: 'medium' } }, disabled: { reasoningEfforts: false },
    } })).toEqual([
      { model: 'a', source: 'override', reasoningEfforts: { off: null, high: 'medium' } },
      { model: 'b', source: 'unknown' },
      { model: 'disabled', source: 'override', reasoningEfforts: false },
    ])
  })

  it('uses the same filters and pins as the offered catalog', () => {
    const report = reasoningCapabilityReport(data, { include: ['gpt-*'], pinned: ['gpt-5.6'] })
    expect(report[0]?.model).toBe('gpt-5.6')
    expect(report.every(row => row.model.startsWith('gpt-') && row.source === 'unknown')).toBe(true)
  })
})

describe('contextFromTags', () => {
  it('accepts exact size labels only', () => {
    expect(contextFromTags(['272K'])).toBe(272_000)
    expect(contextFromTags(['1.05M'])).toBe(1_050_000)
    expect(contextFromTags(['1m'])).toBe(1_000_000)
    expect(contextFromTags(['31B', 'Open model'])).toBeUndefined()
    expect(contextFromTags(['272K tokens'])).toBeUndefined()
    expect(contextFromTags([])).toBeUndefined()
  })
})

describe('buildCards', () => {
  it('pairs display fields with the filtered models in route order', () => {
    const data: TakoPricingModel[] = [
      { model_name: 'b-model', kind: 'chat', description: 'Beta', tags: '272K', vendor_id: 7 },
      { model_name: 'a-model', kind: 'chat', icon: 'alpha', tags: 'Vision,1M', context_length: 1_000_000,
        supported_endpoint_types: ['openai', 'anthropic'], enable_groups: ['default'],
        model_ratio: 2, completion_ratio: 4,
        channels: [
          { channel_name: 'fast', channel_tag: '安全', realized_price_per_million: 6.5, cache_hit_rate: 0.8 },
          { channel_name: 'cheap', realized_price_per_million: 3.2 },
        ] },
      { model_name: 'tool', kind: 'image-generation' },
    ]
    const models = buildCatalog(data, { pinned: ['b-model'] })
    const cards = buildCards(data, models)
    expect(models.map(m => m.id)).toEqual(['b-model', 'a-model'])
    expect(cards.map(c => c.id)).toEqual(['b-model', 'a-model'])
    const a = cards[1]!
    expect(a.vendor).toBe('alpha')
    expect(cards[0]!.description).toBe('Beta')
    expect(a.description).toBeUndefined()
    expect(a.contextWindow).toBe(1_000_000)
    expect(a.vision).toBe(true)
    expect(a.reasoning).toBe(true)
    expect(a.endpoints).toEqual(['openai', 'anthropic'])
    expect(a.groups).toEqual(['default'])
    expect(a.standardPriceUsdPerMillion).toBe(4)
    expect(a.realizedPriceUsdPerMillion).toBe(3.2)
    expect(a.cacheHitRate).toBe(0.8)
    expect(a.channelCount).toBe(2)
    expect(a.channelTag).toBe('安全')
    expect(a.outputRatio).toBe(4)
  })

  it('falls back to a sparse card for models without a pricing row and skips non-chat rows', () => {
    const data: TakoPricingModel[] = [{ model_name: 'kept', kind: 'chat' }, { model_name: 'dropped', kind: 'image-generation' }]
    const models = buildCatalog(data)
    expect(models.map(m => m.id)).toEqual(['kept'])
    const cards = buildCards([{ model_name: 'other' }], models)
    expect(cards).toHaveLength(1)
    expect(cards[0]!.id).toBe('kept')
    expect(cards[0]!.channelCount).toBe(0)
    expect(cards[0]!.tags).toEqual([])
  })

  it('computes per-leg prices, tiered_expr, vendorName, capabilities, and strict discount gating', () => {
    const data: TakoPricingModel[] = [
      {
        model_name: 'deepseek-v4.1-flash',
        vendor_id: 1,
        quota_type: 0,
        model_ratio: 0.28,
        completion_ratio: 4,
        cache_ratio: 0.1,
        context_length: 1_000_000,
        tags: '推理,编码,Vision',
        channels: [{ channel_name: '主力通道', channel_ratio: 7.1, channel_tag: '极速', realized_price_per_million: 1.9, cache_hit_rate: 0.72 }],
        supported_endpoint_types: ['openai', 'anthropic'],
      },
      {
        model_name: 'deepseek-v4-official',
        vendor_id: 1,
        quota_type: 0,
        model_ratio: 0.28,
        completion_ratio: 4,
        supported_endpoint_types: ['openai'],
        channels: [{ channel_name: '官方', channel_ratio: 22 }],
      },
      {
        model_name: 'grok-4.6',
        vendor_id: 2,
        quota_type: 0,
        billing_mode: 'tiered_expr',
        model_ratio: 1,
        completion_ratio: 3,
        billing_expr: 'p * 0.5 + c * 1.5 + cr * 0.1',
        supported_endpoint_types: ['openai'],
        channels: [{ channel_name: '动态路由', channel_ratio: 1, billing_mode: 'tiered_expr', billing_expr: 'p * 0.5 + c * 1.5 + cr * 0.1' }],
      },
      {
        model_name: 'free-chat-model',
        vendor_id: 1,
        quota_type: 0,
        model_ratio: 0,
        tags: '免费',
        supported_endpoint_types: ['openai'],
        channels: [{ channel_name: '免费', channel_ratio: 1 }],
      },
      {
        model_name: 'per-call-chat',
        vendor_id: 2,
        quota_type: 1,
        model_price: 0.06,
        model_ratio: 1,
        supported_endpoint_types: ['openai'],
        channels: [{ channel_name: '按次', channel_ratio: 1 }],
      },
    ]
    const models = buildCatalog(data)
    const cards = buildCards(data, models, {
      vendors: [{ id: 1, name: 'DeepSeek' }, { id: 2, name: 'xAI' }],
      groupRatio: { default: 1 },
    })
    const byId = new Map(cards.map(c => [c.id, c]))

    const flash = byId.get('deepseek-v4.1-flash')!
    expect(flash.vendorName).toBe('DeepSeek')
    expect(flash.billingType).toBe('token')
    expect(flash.capabilities).toEqual(expect.arrayContaining(['reasoning', 'code', 'vision', 'longContext']))
    expect(flash.inputPriceUsdPerMillion).toBeCloseTo(0.28 * 2 * 7.1, 4)
    expect(flash.cachePriceUsdPerMillion).toBeCloseTo(0.28 * 2 * 7.1 * 0.1, 4)
    expect(flash.outputPriceUsdPerMillion).toBeCloseTo(0.28 * 2 * 7.1 * 4, 4)
    expect(flash.officialRatio).toBeCloseTo(7.1 / 21.9, 2)
    expect(flash.channels).toEqual([{ name: '主力通道', tag: '极速', ratio: 7.1 }])

    // Official-priced (ratio >= 21.9 → officialRatio >= 0.99) gets no discount badge
    const official = byId.get('deepseek-v4-official')!
    expect(official.billingType).toBe('token')
    expect(official.officialRatio).toBeUndefined()

    // Dynamic billing_expr parses input/output/cache legs
    const grok = byId.get('grok-4.6')!
    expect(grok.billingType).toBe('dynamic')
    expect(grok.inputPriceUsdPerMillion).toBeCloseTo(0.5, 4)
    expect(grok.outputPriceUsdPerMillion).toBeCloseTo(1.5, 4)
    expect(grok.cachePriceUsdPerMillion).toBeCloseTo(0.1, 4)

    // Strict gate: free and per-call models NEVER receive officialRatio
    const free = byId.get('free-chat-model')!
    expect(free.billingType).toBe('free')
    expect(free.inputPriceUsdPerMillion).toBe(0)
    expect(free.officialRatio).toBeUndefined()

    const perCall = byId.get('per-call-chat')!
    expect(perCall.billingType).toBe('call')
    expect(perCall.callPriceUsd).toBeCloseTo(0.06, 4)
    expect(perCall.officialRatio).toBeUndefined()
  })
})
