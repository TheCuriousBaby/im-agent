// settings 的单元测试：默认值、智能体选择、速度档位与单独配置模型时的沿用规则。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  activeAgent,
  bindModelKeys,
  DEFAULT_AGENT,
  defaultSettings,
  ModelConfigSchema,
  resolveModelConfig,
  SettingsSchema,
  SPEED_PRESETS,
  speedOf,
  toPublicSettings
} from './settings'

const model = (over: Record<string, unknown>) => ModelConfigSchema.parse(over)

test('旧设置使用自动模式，纯执行模式与标题可传给设置页', () => {
  const previous = SettingsSchema.parse({ engine: { replyMode: 'auto' } })
  assert.equal(previous.engine.mode, 'auto')
  assert.equal(previous.engine.targetTitle, '')
  const { engine } = toPublicSettings(SettingsSchema.parse({ engine: { mode: 'executor', targetTitle: 'WeChat' } }))
  assert.equal(engine.mode, 'executor')
  assert.equal(engine.targetTitle, 'WeChat')
})

test('默认设置包含一个已开启的默认智能体，回复方式为确认', () => {
  const s = defaultSettings()
  assert.equal(s.agents.length, 1)
  assert.equal(activeAgent(s).id, DEFAULT_AGENT.id)
  assert.equal(s.engine.replyMode, 'confirm')
})

test('智能体：已启用的置顶优先，没有启用则回退到内置默认', () => {
  const base = defaultSettings()
  const a = { ...DEFAULT_AGENT, id: 'a', name: 'A', enabled: true, pinned: false }
  const b = { ...DEFAULT_AGENT, id: 'b', name: 'B', enabled: true, pinned: true }
  assert.equal(activeAgent({ agents: [a, b] }).id, 'b')
  assert.equal(activeAgent({ agents: [{ ...a, enabled: false }] }).id, DEFAULT_AGENT.id)
  assert.equal(activeAgent(base).id, DEFAULT_AGENT.id)
})

test('速度档位与轮询间隔互相换算，不在档位上时为自定义', () => {
  const fast = SPEED_PRESETS.fast
  assert.equal(speedOf({ pollIntervalMs: fast.pollIntervalMs, afterReplyPollMs: fast.afterReplyPollMs }), 'fast')
  assert.equal(speedOf(defaultSettings().engine), 'standard')
  assert.equal(speedOf({ pollIntervalMs: 3333, afterReplyPollMs: 1500 }), 'custom')
})

test('回复模型没填密钥与端点时沿用识别模型，其他字段保持自己的', () => {
  const vision = model({ baseUrl: 'https://v/v1', apiKey: 'key-v', model: 'vl' })
  const reply = model({ model: 'text-big', wire: 'responses' })
  const resolved = resolveModelConfig({ vision, reply, profile: null }, 'reply')
  assert.equal(resolved.baseUrl, 'https://v/v1')
  assert.equal(resolved.apiKey, 'key-v')
  assert.equal(resolved.model, 'text-big')
  assert.equal(resolved.wire, 'responses')
})

test('单独配置了密钥时不被覆盖；画像沿用回复再沿用识别', () => {
  const vision = model({ baseUrl: 'https://v/v1', apiKey: 'key-v', model: 'vl' })
  const reply = model({ apiKey: 'key-r', model: 'text' })
  const profile = model({ model: 'mini' })
  const resolved = resolveModelConfig({ vision, reply, profile }, 'profile')
  assert.equal(resolved.apiKey, 'key-r')
  assert.equal(resolved.baseUrl, 'https://v/v1')
  assert.equal(resolved.model, 'mini')
  assert.equal(resolveModelConfig({ vision, reply: null, profile: null }, 'profile').model, 'vl')
})

test('不同端点不继承密钥，尾部斜杠不影响同一端点的继承', () => {
  const vision = model({ baseUrl: 'https://vision.test/v1', apiKey: 'key-v' })
  const reply = model({ baseUrl: 'https://text.test/v1', apiKey: 'key-r' })
  assert.equal(resolveModelConfig({ vision, reply: { ...reply, apiKey: '' }, profile: null }, 'reply').apiKey, '')
  const profile = model({ baseUrl: 'https://text.test/other' })
  assert.equal(resolveModelConfig({ vision, reply, profile }, 'profile').apiKey, '')
  assert.equal(resolveModelConfig({ vision, reply, profile: { ...profile, baseUrl: `${reply.baseUrl}/` } }, 'profile').apiKey, 'key-r')
})

test('端点未变更时保留已保存的密钥', () => {
  const vision = model({ baseUrl: 'https://vision.test/v1', apiKey: 'key-v' })
  const reply = model({ baseUrl: 'https://text.test/v1', apiKey: 'key-r' })
  const previous = { vision, reply, profile: null }
  const next = bindModelKeys({
    vision: { ...vision, baseUrl: `${vision.baseUrl}/`, apiKey: '' },
    reply: { ...reply, model: 'another-model', apiKey: '' },
    profile: null
  }, previous)
  assert.equal(next.vision.apiKey, 'key-v')
  assert.equal(next.reply?.apiKey, 'key-r')
})

test('更换端点既不能保留旧密钥，也不能继承其他端点的密钥', () => {
  const vision = model({ baseUrl: 'https://vision.test/v1', apiKey: 'key-v' })
  const reply = model({ baseUrl: 'https://text.test/v1', apiKey: 'key-r' })
  const newReply = model({ baseUrl: 'https://new.test/v1' })
  const draft = { vision: { ...vision, apiKey: '' }, reply: newReply, profile: null }
  assert.throws(() => bindModelKeys(draft, { vision, reply, profile: null }), /回复模型.*密钥/)
  assert.throws(() => bindModelKeys(draft, { vision, reply: null, profile: null }), /回复模型.*密钥/)
  const next = bindModelKeys({ ...draft, reply: { ...newReply, apiKey: 'key-new' } }, { vision, reply, profile: null })
  assert.equal(next.reply?.apiKey, 'key-new')
  assert.equal(next.reply?.baseUrl, newReply.baseUrl)
})

test('上一级改端点时不搬迁下一级自己的密钥，但可以继承新端点的新密钥', () => {
  const vision = model({ baseUrl: 'https://vision.test/v1', apiKey: 'key-v' })
  const reply = model({ apiKey: 'key-r' })
  const newVision = model({ baseUrl: 'https://new.test/v1', apiKey: 'key-new' })
  assert.throws(() => bindModelKeys({ vision: { ...newVision, apiKey: '' }, reply: null, profile: null }, { vision, reply: null, profile: null }), /识别模型.*密钥/)
  const draft = { vision: newVision, reply: { ...reply, apiKey: '' }, profile: null }
  assert.throws(() => bindModelKeys(draft, { vision, reply, profile: null }), /回复模型.*密钥/)
  const next = bindModelKeys(draft, { vision, reply: draft.reply, profile: null })
  assert.equal(resolveModelConfig(next, 'reply').apiKey, 'key-new')
})

test('上一级换端点时失去继承密钥的独立端点需要补填密钥', () => {
  const vision = model({ baseUrl: 'https://vision.test/v1', apiKey: 'key-v' })
  const reply = model({ baseUrl: vision.baseUrl })
  const previous = { vision, reply, profile: null }
  const draft = { ...previous, vision: model({ baseUrl: 'https://new.test/v1', apiKey: 'key-new' }) }
  assert.throws(() => bindModelKeys(draft, previous), /回复模型.*密钥/)
})

test('公开设置仅返回模型密钥和远程令牌的设置状态', () => {
  const apiKey = 'fixture-model-api-key'
  const token = 'fixture-remote-token'
  const settings = SettingsSchema.parse({
    vision: { apiKey },
    reply: { apiKey },
    profile: { apiKey },
    remote: { token }
  })
  const publicSettings = toPublicSettings(settings)

  for (const config of [publicSettings.vision, publicSettings.reply, publicSettings.profile]) {
    assert.ok(config)
    assert.equal(Object.hasOwn(config, 'apiKey'), false)
    assert.equal(config.apiKeySet, true)
  }
  assert.equal(Object.hasOwn(publicSettings.remote, 'token'), false)
  assert.equal(publicSettings.remote.tokenSet, true)

  const json = JSON.stringify(publicSettings)
  assert.ok(!json.includes(apiKey))
  assert.ok(!json.includes(token))
})

test('端点、密钥、模型名两端的空白（如粘贴带入的制表符）会被去掉', () => {
  const parsed = ModelConfigSchema.parse({ baseUrl: ' https://v/v1 ', apiKey: '\tkey\n', model: '\tqwen3.7-plus ' })
  assert.equal(parsed.baseUrl, 'https://v/v1')
  assert.equal(parsed.apiKey, 'key')
  assert.equal(parsed.model, 'qwen3.7-plus')
})
