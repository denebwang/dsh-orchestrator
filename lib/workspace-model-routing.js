import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDelegatedChild } from './gate.js'
import { INHERIT_AGENT_PRESET_SENTINEL } from './worker.js'

/** @typedef {{ scenario: string, scenarioLabel?: string, provider: string, model: string, reasoningEffort?: string, agentPreset?: string }} Entry */
/** @typedef {{ enabled: boolean, entries: Entry[] }} Config */
/**
 * @typedef {Config & { sessionId: string, available: boolean, workspaceRoot: string,
 *   fileName: 'dsh-orchestrator-model.md', fileExists: boolean }} Result
 */
/** @typedef {{ ok: false, error: { code: string, message: string } }} Failure */
/** @typedef {ReturnType<typeof createWorkspaceModelRouting>} WorkspaceModelRouting */

/** @type {'dsh-orchestrator-model.md'} Workspace-relative model routing file name. */
export const WORKSPACE_MODEL_FILE = 'dsh-orchestrator-model.md'
/** @type {RegExp} Match the standalone model routing switch marker. */
export const WORKSPACE_MODEL_MARKER_RE = /^<!--\s*dsh-orchestrator-model:\s*enabled=(true|false)\s*-->$/m

const REQUIRED_ENTRY_FIELDS = ['scenario', 'provider', 'model']
const ENTRY_FIELDS = [...REQUIRED_ENTRY_FIELDS, 'reasoningEffort', 'agentPreset', 'scenarioLabel', 'enabled', 'fallbackRoutes']
const RESULT_FIELDS = [
  'sessionId', 'available', 'workspaceRoot', 'fileName', 'fileExists', 'enabled', 'entries',
]
const TABLE_HEADER = ['使用场景', 'provider', 'model', 'reasoning_effort']
const TABLE_HEADER_WITH_PRESET = [...TABLE_HEADER, 'agent_preset']
const MAX_CONFIG_ENTRIES = 64
/** @type {number} Maximum custom scenario routes accepted by configuration writes. */
export const MAX_SCENARIO_ROUTING_ENTRIES = MAX_CONFIG_ENTRIES
/** Maximum number of named, user-defined scenario routing presets. */
export const MAX_SCENARIO_ROUTING_PRESETS = 24
const MAX_SCENARIO_PRESET_NAME = 64
/** @type {number} Maximum fallback routes accepted in one bound fallback chain. */
export const MAX_FALLBACK_ROUTES = 16
const RENAME_LOCK_CODES = new Set(['EACCES', 'EBUSY', 'EPERM'])

function nonempty(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${field} must be a non-empty string`)
  }
  return value
}

function hasFields(value, required, allowed = required) {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every((key) => allowed.includes(key))
}

/**
 * Validate and normalize one fallback model route.
 * Only `{ provider, model, reasoningEffort? }` is accepted. A blank effort or
 * case-insensitive `off` means "use the provider default" and is omitted.
 * @param {unknown} value
 * @param {string} [field] Error-message prefix.
 * @returns {{ provider: string, model: string, reasoningEffort?: string }}
 */
export function parseFallbackRoute(value, field = 'fallbackRoute') {
  if (!hasFields(value, ['provider', 'model'], ['provider', 'model', 'reasoningEffort'])) {
    throw new TypeError(`${field} expects provider, model and optional reasoningEffort`)
  }
  const route = {
    provider: nonempty(value.provider, `${field}.provider`).trim(),
    model: nonempty(value.model, `${field}.model`).trim(),
  }
  if (Object.hasOwn(value, 'reasoningEffort') && value.reasoningEffort !== undefined) {
    if (typeof value.reasoningEffort !== 'string') {
      throw new TypeError(`${field}.reasoningEffort must be a string`)
    }
    const effort = value.reasoningEffort.trim()
    if (effort && effort.toLowerCase() !== 'off') route.reasoningEffort = effort
  }
  return route
}

/**
 * Validate an ordered fallback chain. Empty arrays are valid (explicitly no fallback).
 * @param {unknown} value
 * @param {string} [field] Error-message prefix.
 * @returns {{ provider: string, model: string, reasoningEffort?: string }[]}
 */
export function parseFallbackRoutes(value, field = 'fallbackRoutes') {
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`)
  if (value.length > MAX_FALLBACK_ROUTES) {
    throw new TypeError(`${field} must contain at most ${MAX_FALLBACK_ROUTES} routes`)
  }
  return Array.from(value, (item, index) => parseFallbackRoute(item, `${field}[${index}]`))
}

/**
 * Tolerantly read a fallback chain from possibly damaged persisted configuration.
 * Invalid entries are skipped; at most {@link MAX_FALLBACK_ROUTES} routes are kept.
 * @param {unknown} value
 * @returns {{ provider: string, model: string, reasoningEffort?: string }[]}
 */
export function sanitizeFallbackRoutes(value) {
  if (!Array.isArray(value)) return []
  const routes = []
  for (const [index, item] of value.entries()) {
    try {
      routes.push(parseFallbackRoute(item, `fallbackRoutes[${index}]`))
    } catch {
      // A malformed fallback route must not disable the rest of the chain.
    }
    if (routes.length === MAX_FALLBACK_ROUTES) break
  }
  return routes
}

/**
 * Per-entry switches migrated from the legacy global scenario switch without losing
 * any entry or field. Entries that already carry a boolean `enabled` are left as-is;
 * when the old switch was off every unset entry becomes explicitly disabled.
 * @param {unknown} entries
 * @param {boolean} scenarioRoutingEnabled Legacy global switch.
 * @returns {object[]} Shallow copies; the input is never mutated.
 */
export function migrateLegacyScenarioSwitch(entries, scenarioRoutingEnabled) {
  if (!Array.isArray(entries)) return []
  return entries.map((entry) => {
    if (entry === null || typeof entry !== 'object') return entry
    if (scenarioRoutingEnabled === false && typeof entry.enabled !== 'boolean') {
      return { ...entry, enabled: false }
    }
    return { ...entry }
  })
}

/**
 * A per-entry switch wins over the global switch; an unset entry follows the global one.
 * @param {{ enabled?: boolean } | null | undefined} entry
 * @param {boolean} [globalEnabled]
 * @returns {boolean}
 */
export function isScenarioEntryEnabled(entry, globalEnabled = true) {
  if (typeof entry?.enabled === 'boolean') return entry.enabled
  return globalEnabled !== false
}

/**
 * Resolve the fallback chain currently bound to a dispatch source. The caller passes
 * fresh configuration on every call, so edits take effect without rebinding the child.
 * Tiers: follow default (field omitted), custom chain (non-empty array, never appended
 * to defaults), or no fallback (explicit empty array).
 * @param {{ sourceKind?: 'default' | 'scenario' | 'ad-hoc', scenarioKey?: string,
 *   entries?: object[], defaultFallbackRoutes?: unknown, workerFallbackEnabled?: boolean }} [options]
 * @returns {{ enabled: boolean, mode: 'disabled' | 'default' | 'inherit' | 'custom' | 'none',
 *   routes: { provider: string, model: string, reasoningEffort?: string }[], matchedScenario: string | null }}
 */
export function resolveBoundFallbackChain({
  sourceKind = 'default', scenarioKey, entries = [], defaultFallbackRoutes = [], workerFallbackEnabled = false,
} = {}) {
  if (!workerFallbackEnabled) return { enabled: false, mode: 'disabled', routes: [], matchedScenario: null }
  if (sourceKind === 'ad-hoc') return { enabled: true, mode: 'none', routes: [], matchedScenario: null }
  if (sourceKind !== 'scenario') {
    return { enabled: true, mode: 'default', routes: sanitizeFallbackRoutes(defaultFallbackRoutes), matchedScenario: null }
  }
  const key = typeof scenarioKey === 'string' ? scenarioKey.trim() : ''
  const entry = key === '' || !Array.isArray(entries) ? undefined : entries.find((candidate) => {
    if (candidate === null || typeof candidate !== 'object') return false
    const scenario = typeof candidate.scenario === 'string' ? candidate.scenario.trim() : ''
    const label = typeof candidate.scenarioLabel === 'string' ? candidate.scenarioLabel.trim() : ''
    return scenario === key || label === key
  })
  if (entry === undefined) {
    return { enabled: true, mode: 'inherit', routes: sanitizeFallbackRoutes(defaultFallbackRoutes), matchedScenario: null }
  }
  const matchedScenario = entry.scenario
  if (!Array.isArray(entry.fallbackRoutes)) {
    // `undefined` follows the default chain; a damaged non-array value falls back to the same safe tier.
    return { enabled: true, mode: 'inherit', routes: sanitizeFallbackRoutes(defaultFallbackRoutes), matchedScenario }
  }
  if (entry.fallbackRoutes.length === 0) {
    return { enabled: true, mode: 'none', routes: [], matchedScenario }
  }
  return { enabled: true, mode: 'custom', routes: sanitizeFallbackRoutes(entry.fallbackRoutes), matchedScenario }
}

/**
 * Validate and normalize a single workspace model route.
 * @param {unknown} value
 * @returns {Entry}
 */
export function parseWorkspaceRoutingEntry(value) {
  if (!hasFields(value, REQUIRED_ENTRY_FIELDS, ENTRY_FIELDS)) {
    throw new TypeError('expected scenario, provider, model and optional reasoningEffort, agentPreset, scenarioLabel, enabled, fallbackRoutes')
  }
  const scenario = typeof value.scenario === 'string'
    ? value.scenario.replace(/[\r\n\u2028\u2029]/g, '') : value.scenario
  const entry = {
    scenario: nonempty(scenario, 'scenario').trim(),
    provider: nonempty(value.provider, 'provider').trim(),
    model: nonempty(value.model, 'model').trim(),
  }
  if (Object.hasOwn(value, 'reasoningEffort')) {
    if (typeof value.reasoningEffort !== 'string') {
      throw new TypeError('reasoningEffort must be a string')
    }
    const effort = value.reasoningEffort.trim()
    if (effort) entry.reasoningEffort = effort
  }
  if (Object.hasOwn(value, 'agentPreset')) {
    if (typeof value.agentPreset !== 'string') {
      throw new TypeError('agentPreset must be a string')
    }
    const preset = value.agentPreset.trim()
    if (preset) entry.agentPreset = preset
  }
  if (Object.hasOwn(value, 'scenarioLabel')) {
    if (typeof value.scenarioLabel !== 'string') throw new TypeError('scenarioLabel must be a string')
    const label = value.scenarioLabel.replace(/[\r\n\u2028\u2029]/g, '').trim()
    if (label) entry.scenarioLabel = label
  }
  // Optional 6A fields are written only when explicitly present (and not undefined), so
  // every legacy deep-equality expectation keeps its exact shape.
  if (Object.hasOwn(value, 'enabled') && value.enabled !== undefined) {
    if (typeof value.enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
    entry.enabled = value.enabled
  }
  if (Object.hasOwn(value, 'fallbackRoutes') && value.fallbackRoutes !== undefined) {
    entry.fallbackRoutes = parseFallbackRoutes(value.fallbackRoutes, 'fallbackRoutes')
  }
  return entry
}

function parseEntries(value) {
  if (!Array.isArray(value)) throw new TypeError('entries must be an array')
  return Array.from(value, parseWorkspaceRoutingEntry)
}

/**
 * Validate and copy a bounded custom scenario routing table.
 * @param {unknown} value
 * @returns {Entry[]}
 */
export function parseScenarioRoutingEntries(value) {
  if (!Array.isArray(value)) throw new TypeError('entries must be an array')
  if (value.length > MAX_SCENARIO_ROUTING_ENTRIES) {
    throw new TypeError(`entries must contain at most ${MAX_SCENARIO_ROUTING_ENTRIES} routes`)
  }
  return Array.from(value, parseWorkspaceRoutingEntry)
}

/**
 * Read valid scenario routes from a possibly damaged global profile.
 * @param {unknown} value
 * @returns {Entry[]}
 */
export function sanitizeScenarioRoutingEntries(value) {
  if (!Array.isArray(value)) return []
  const entries = []
  for (const item of value) {
    try {
      entries.push(parseWorkspaceRoutingEntry(item))
    } catch {
      // A malformed optional route must not break session configuration resolution.
    }
    if (entries.length === MAX_SCENARIO_ROUTING_ENTRIES) break
  }
  return entries
}

/**
 * Validate and copy one named scenario routing preset. A preset owns a complete
 * scenario table (including v2 per-entry switches and fallback chains), so switching
 * can move every configured scenario to another provider/model at once.
 * @param {unknown} value
 * @returns {{ id: string, name: string, entries: Entry[] }}
 */
export function parseScenarioRoutingPreset(value) {
  if (!hasFields(value, ['id', 'name', 'entries'], ['id', 'name', 'entries', 'workerRoute'])) {
    throw new TypeError('expected scenario routing preset with id, name, entries and optional workerRoute')
  }
  const id = nonempty(typeof value.id === 'string' ? value.id.trim() : value.id, 'preset.id').trim()
  const name = nonempty(typeof value.name === 'string'
    ? value.name.replace(/[\r\n\u2028\u2029]/g, '').trim() : value.name, 'preset.name').trim()
  if (id.length > 128) throw new TypeError('preset.id must contain at most 128 characters')
  if (name.length > MAX_SCENARIO_PRESET_NAME) {
    throw new TypeError(`preset.name must contain at most ${MAX_SCENARIO_PRESET_NAME} characters`)
  }
  const preset = { id, name, entries: parseScenarioRoutingEntries(value.entries) }
  // Optional so presets written before this feature remain valid. Normalization
  // materializes the owning scope's default worker route when omitted.
  if (Object.hasOwn(value, 'workerRoute') && value.workerRoute !== undefined) {
    preset.workerRoute = value.workerRoute === null ? null : parseFallbackRoute(value.workerRoute, 'preset.workerRoute')
  }
  return preset
}

/**
 * Validate the named preset library accepted by configuration writes.
 * @param {unknown} value
 * @returns {{ id: string, name: string, entries: Entry[] }[]}
 */
export function parseScenarioRoutingPresets(value) {
  if (!Array.isArray(value)) throw new TypeError('presets must be an array')
  if (value.length > MAX_SCENARIO_ROUTING_PRESETS) {
    throw new TypeError(`presets must contain at most ${MAX_SCENARIO_ROUTING_PRESETS} presets`)
  }
  const presets = Array.from(value, parseScenarioRoutingPreset)
  const ids = new Set()
  for (const preset of presets) {
    if (ids.has(preset.id)) throw new TypeError(`duplicate scenario routing preset id: ${preset.id}`)
    ids.add(preset.id)
  }
  return presets
}

/**
 * Read valid presets from a possibly damaged global profile.
 * @param {unknown} value
 * @returns {{ id: string, name: string, entries: Entry[] }[]}
 */
export function sanitizeScenarioRoutingPresets(value) {
  if (!Array.isArray(value)) return []
  const presets = []
  const ids = new Set()
  for (const item of value) {
    try {
      const preset = parseScenarioRoutingPreset(item)
      if (ids.has(preset.id)) continue
      ids.add(preset.id)
      presets.push(preset)
    } catch {
      // A malformed optional preset must not break the rest of the routing workbench.
    }
    if (presets.length === MAX_SCENARIO_ROUTING_PRESETS) break
  }
  return presets
}

/**
 * Materialize the v2 per-entry switch for a table written by the v1 fork or by a
 * pre-v2 editor. Missing switches inherit the scope's legacy summary once; after
 * that every persisted entry carries an explicit boolean.
 * @param {unknown} entries
 * @param {boolean} inheritedEnabled
 * @returns {Entry[]}
 */
export function materializeScenarioRoutingEntries(entries, inheritedEnabled) {
  return sanitizeScenarioRoutingEntries(entries).map((entry) =>
    typeof entry.enabled === 'boolean' ? entry : { ...entry, enabled: inheritedEnabled === true })
}

/**
 * Normalize a preset library into the current scope's explicit v2 row switches.
 * The legacy summary is captured here, before any new edit can change it.
 * @param {unknown} presets
 * @param {boolean} inheritedEnabled
 * @param {unknown} [inheritedWorkerRoute] Flat default worker route of the owning scope; only presets without the field inherit it.
 * @returns {{ id: string, name: string, entries: Entry[], workerRoute: object | null }[]}
 */
export function normalizeScenarioRoutingPresets(presets, inheritedEnabled, inheritedWorkerRoute = null) {
  const inherited = inheritedWorkerRoute == null ? null : parseFallbackRoute(inheritedWorkerRoute, 'workerRoute')
  return sanitizeScenarioRoutingPresets(presets).map((preset) => ({
    ...preset,
    entries: materializeScenarioRoutingEntries(preset.entries, inheritedEnabled),
    // Every normalized preset owns its default subagent route. null means follow
    // the parent model; a missing legacy field inherits the owning scope's route.
    workerRoute: Object.hasOwn(preset, 'workerRoute')
      ? preset.workerRoute === null ? null : parseFallbackRoute(preset.workerRoute, 'preset.workerRoute')
      : inherited === null ? null : { ...inherited },
  }))
}

/**
 * Pick the active preset's table. Without a matching preset, fall back to the
 * flat `scenarioRoutingEntries` table so legacy configurations keep working.
 * @param {unknown} entries
 * @param {unknown} presets
 * @param {unknown} activePreset
 * @returns {Entry[]}
 */
export function resolveScenarioRoutingEntries(entries, presets, activePreset) {
  const id = typeof activePreset === 'string' ? activePreset.trim() : ''
  if (id !== '') {
    const matched = sanitizeScenarioRoutingPresets(presets).find((preset) => preset.id === id)
    if (matched) return matched.entries
  }
  return sanitizeScenarioRoutingEntries(entries)
}

/**
 * Pick the default subagent route owned by the active preset. null explicitly means
 * follow the parent model. A pre-feature preset without the field, or an unknown
 * active id, inherits the flat default worker route of the scope.
 * @param {object | null | undefined} route Flat default worker route of the scope.
 * @param {unknown} presets
 * @param {unknown} activePreset
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | null}
 */
export function resolvePresetWorkerRoute(route, presets, activePreset) {
  const id = typeof activePreset === 'string' ? activePreset.trim() : ''
  if (id !== '') {
    const matched = sanitizeScenarioRoutingPresets(presets).find((preset) => preset.id === id)
    if (matched && Object.hasOwn(matched, 'workerRoute')) {
      return matched.workerRoute === null ? null : parseFallbackRoute(matched.workerRoute, 'preset.workerRoute')
    }
  }
  return route == null ? null : parseFallbackRoute(route, 'workerRoute')
}

/**
 * Validate the exact configuration accepted by a workspace routing write.
 * @param {unknown} value
 * @returns {Config}
 */
export function parseWorkspaceRoutingConfig(value) {
  if (!hasFields(value, ['enabled', 'entries']) || typeof value.enabled !== 'boolean') {
    throw new TypeError('expected enabled (boolean) and entries')
  }
  if (Array.isArray(value.entries) && value.entries.length > MAX_CONFIG_ENTRIES) {
    throw new TypeError(`entries must contain at most ${MAX_CONFIG_ENTRIES} routes`)
  }
  return { enabled: value.enabled, entries: parseEntries(value.entries) }
}

/**
 * Validate a strict workspace routing Remote result or a structured failure.
 * @param {unknown} value
 * @returns {Result | Failure}
 */
export function parseWorkspaceRoutingResult(value) {
  if (value?.ok === false) {
    if (!hasFields(value, ['ok', 'error']) || !hasFields(value.error, ['code', 'message'])) {
      throw new TypeError('expected a failure with an error code and message')
    }
    nonempty(value.error.code, 'error code')
    nonempty(value.error.message, 'error message')
    return value
  }
  if (!hasFields(value, RESULT_FIELDS) || value.fileName !== WORKSPACE_MODEL_FILE ||
      typeof value.workspaceRoot !== 'string' || typeof value.available !== 'boolean' ||
      typeof value.enabled !== 'boolean' || typeof value.fileExists !== 'boolean') {
    throw new TypeError(`expected workspace routing result with fields ${RESULT_FIELDS.join(', ')}`)
  }
  nonempty(value.sessionId, 'sessionId')
  return { ...value, entries: parseEntries(value.entries) }
}

function escapeCell(value) {
  return value.replace(/[\\|\r\n\u2028\u2029]/g, (char) => {
    if (char === '\\' || char === '|') return '\\' + char
    return '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')
  })
}

function unescapeCell(value) {
  return value.replace(/\\([\\|]|u(?:000[ad]|202[89]))/g, (_, escape) => {
    return escape.length === 1 ? escape : String.fromCharCode(parseInt(escape.slice(1), 16))
  })
}

function codeCell(value) {
  const escaped = escapeCell(value)
  const fence = '`'.repeat(1 + Math.max(0, ...[...escaped.matchAll(/`+/g)].map(([run]) => run.length)))
  const pad = escaped.startsWith('`') || escaped.endsWith('`') ? ' ' : ''
  return fence + pad + escaped + pad + fence
}

function hasAnyAgentPreset(entries) {
  return Array.isArray(entries) && entries.some((entry) => typeof entry?.agentPreset === 'string' && entry.agentPreset.trim() !== '')
}

function formatAgentPresetCell(agentPreset) {
  const preset = typeof agentPreset === 'string' ? agentPreset.trim() : ''
  if (!preset) return '-'
  if (preset === INHERIT_AGENT_PRESET_SENTINEL || preset === 'inherit') return codeCell('inherit')
  return codeCell(preset)
}

function formatTable(entries) {
  const withPreset = hasAnyAgentPreset(entries)
  const header = withPreset ? TABLE_HEADER_WITH_PRESET : TABLE_HEADER
  const rows = entries.map(({ scenario, provider, model, reasoningEffort, agentPreset }) => [
    escapeCell(scenario), codeCell(provider), codeCell(model),
    reasoningEffort ? codeCell(reasoningEffort) : '-',
    ...(withPreset ? [formatAgentPresetCell(agentPreset)] : []),
  ])
  return [header, header.map(() => '---'), ...rows]
    .map((row) => `| ${row.join(' | ')} |`)
    .join('\n')
}

/**
 * Render the workspace configuration as an editable Markdown document.
 * @param {Config} config
 * @returns {string}
 */
export function formatWorkspaceModelFile(config) {
  const { enabled, entries } = parseWorkspaceRoutingConfig(config)
  return [
    `<!-- dsh-orchestrator-model: enabled=${enabled} -->`,
    '',
    '# 工作区级模型指定（dsh-orchestrator）',
    '',
    '调度开启时，主代理可按任务场景选用下表中的模型。推理强度可留空。',
    '',
    formatTable(entries),
    '',
  ].join('\n')
}

function splitTableRow(line) {
  const cells = []
  const row = line.trim()
  let start = 0
  for (let index = 0; index < row.length; index += 1) {
    if (row[index] === '\\' && /[\\|]/.test(row[index + 1] ?? '')) {
      index += 1
    } else if (row[index] === '|') {
      cells.push(row.slice(start, index).trim())
      start = index + 1
    }
  }
  if (!cells.length) return []
  if (row.startsWith('|')) cells.shift()
  if (start < row.length) cells.push(row.slice(start).trim())
  return cells
}

function codeValue(cell) {
  const span = /^(`+)([\s\S]*?)\1$/.exec(cell)
  return unescapeCell(span ? span[2].trim() : cell).trim()
}

/**
 * Read the switch and complete routes from generated or hand-written Markdown.
 * @param {string} content
 * @returns {Config}
 */
export function parseWorkspaceModelFile(content) {
  const source = content.replace(/^\uFEFF/, '')
  const marker = WORKSPACE_MODEL_MARKER_RE.exec(source)
  const rows = source.split(/\r\n?|\n/).map(splitTableRow)
  const separator = (row) => row.length >= 3 && row.every((cell) => /^:?-+:?$/.test(cell))
  const entries = []
  const isHeader = (row) => (row.length === TABLE_HEADER.length && TABLE_HEADER.every((cell, column) => cell === row[column])) ||
    (row.length === TABLE_HEADER_WITH_PRESET.length && TABLE_HEADER_WITH_PRESET.every((cell, column) => cell === row[column]))
  for (const [index, row] of rows.entries()) {
    if (row.length < 3 || row.length > 5 || separator(row) ||
        (rows[index + 1] && separator(rows[index + 1])) ||
        isHeader(row)) continue
    const [scenario, provider, model, effort = '', preset = ''] = row
    const label = unescapeCell(scenario).replace(/[\r\n\u2028\u2029]/g, '').trim()
    const providerName = codeValue(provider)
    const modelName = codeValue(model)
    if (!label || !providerName || !modelName) continue
    const reasoningEffort = codeValue(effort)
    const rawPreset = codeValue(preset)
    const agentPreset = rawPreset === 'inherit' ? INHERIT_AGENT_PRESET_SENTINEL : rawPreset
    entries.push({
      scenario: label, provider: providerName, model: modelName,
      ...(reasoningEffort && reasoningEffort !== '-' && { reasoningEffort }),
      ...(agentPreset && agentPreset !== '-' && { agentPreset }),
    })
  }
  return { enabled: marker?.[1] !== 'false', entries }
}

/**
 * Describe workspace routes and their precedence to the main agent.
 * @param {Config | null | undefined} state
 * @returns {string}
 */
export function formatWorkspaceRoutingPrompt(state) {
  if (state?.enabled !== true || !Array.isArray(state?.entries)) return ''
  const entries = state.entries.filter((entry) =>
    entry !== null && typeof entry === 'object' && isScenarioEntryEnabled(entry, true))
  if (entries.length === 0) return ''
  const withPreset = hasAnyAgentPreset(entries)
  return [
    '工作区级模型指定（dsh-orchestrator-model.md）',
    '',
    '调用 delegate 或 orchestrate 前，根据当前任务判断适用场景，显式填入对应的 provider 和 model。表中列出 reasoning_effort 时一并填入。' +
      (withPreset ? '表中列出 agent_preset 时一并填入 delegate 或 orchestrate 的 agent_preset 参数。' : ''),
    '当前用户消息显式指定的模型优先于本表。无匹配场景时，省略路由参数，使用默认配置。',
    '',
    formatTable(entries),
  ].join('\n')
}

/**
 * Describe the effective custom scenario routes for subagent dispatch.
 * @param {Config | null | undefined} state
 * @returns {string}
 */
export function formatScenarioRoutingPrompt(state) {
  if (state === null || typeof state !== 'object' || !Array.isArray(state.entries)) return ''
  // Per-entry switches win; an entry left unset follows the legacy global switch.
  const entries = state.entries.filter((entry) =>
    entry !== null && typeof entry === 'object' && isScenarioEntryEnabled(entry, state.enabled === true))
  if (entries.length === 0) return ''
  const withPreset = hasAnyAgentPreset(entries)
  return [
    '子代理自定义情形模型指定（dsh-orchestrator）',
    '',
    '调用 delegate 或 orchestrate 前，根据当前任务判断适用场景，显式填入对应的 provider 和 model。表中列出 reasoning_effort 时一并填入。' +
      (withPreset ? '表中列出 agent_preset 时一并填入 delegate 或 orchestrate 的 agent_preset 参数。' : ''),
    '当前用户消息显式指定的模型优先于本表。无匹配场景时，省略路由参数，使用默认子代理配置。',
    '',
    formatTable(entries),
  ].join('\n')
}

/**
 * Create a synchronous prompt reader that reparses the file only after it changes.
 * @returns {(cwd: string | null | undefined) => string}
 */
export function createWorkspaceRoutingReader() {
  const cache = new Map()
  return (cwd) => {
    if (typeof cwd !== 'string' || !cwd.trim()) return ''
    const filename = path.resolve(cwd, WORKSPACE_MODEL_FILE)
    try {
      const stat = fs.statSync(filename)
      if (stat.isFile()) {
        const previous = cache.get(filename)
        const { mtimeMs, size, ino, ctimeMs } = stat
        if (previous?.mtimeMs === mtimeMs && previous.size === size &&
            previous.ino === ino && previous.ctimeMs === ctimeMs) return previous.prompt
        const prompt = formatWorkspaceRoutingPrompt(parseWorkspaceModelFile(fs.readFileSync(filename, 'utf8')))
        cache.set(filename, { mtimeMs, size, ino, ctimeMs, prompt })
        return prompt
      }
    } catch {
      // This optional prompt must not prevent a model step when the file is unreadable.
    }
    cache.delete(filename)
    return ''
  }
}

function service(ctx, name) {
  try {
    return ctx?.get?.(name) ?? ctx?.[name]
  } catch {
    return undefined
  }
}

const isSessionId = (value) => typeof value === 'string' && value.trim() !== ''
const headerOf = (observation) => observation?.header ?? observation?.session?.header ?? observation?.session

function liveDirectory(service, session) {
  try {
    const value = service?.get?.(session)
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  } catch {
    return undefined
  }
}

function agentDirectory(agent, workingDirectory) {
  return liveDirectory(workingDirectory, agent?.session) ?? agent?.session?.header?.cwd
}

async function directoryOf(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return undefined
  try {
    const root = path.resolve(cwd)
    if ((await fs.promises.stat(root)).isDirectory()) return await fs.promises.realpath(root)
  } catch {
    // Stale session headers can point at deleted worktrees or missing drives.
  }
  return undefined
}

/**
 * Resolve the existing workspace directory of a live or historical session.
 * @param {object} ctx - Host session services.
 * @param {string} sessionId
 * @param {Function | { get?: Function }} [workingDirectory] - Optional live directory
 *   service; otherwise read from ctx.get('workingDirectory') ?? ctx.workingDirectory.
 * @returns {Promise<string | undefined>}
 */
export async function resolveSessionWorkspaceRoot(ctx, sessionId, workingDirectory) {
  const agents = service(ctx, 'agents')
  const sessions = service(ctx, 'sessions')
  const query = service(ctx, 'sessionQuery')
  const liveDirectoryService = workingDirectory ?? service(ctx, 'workingDirectory') ?? ctx?.workspaceDirectory
  const sources = [
    (id) => agents?.get?.(id),
    async (id) => ({ session: await sessions?.get?.(id) }),
    ...['observeSession', 'readSession'].filter((method) => typeof query?.[method] === 'function')
      .map((method) => async (id) => {
        const observation = await query[method](id)
        try {
          return { session: { header: headerOf(observation) } }
        } finally {
          observation?.[Symbol.dispose]?.()
        }
      }),
  ]
  if (typeof query?.inspectSession === 'function') {
    sources.push(async (id) => {
      let header
      const inspected = await query.inspectSession(id, (observation) => {
        header = headerOf(observation)
        return header
      })
      return { session: { header: header ?? headerOf(inspected) } }
    })
  }

  const seen = new Set()
  async function resolve(id) {
    if (!isSessionId(id) || seen.has(id)) return undefined
    seen.add(id)
    for (const lookup of sources) {
      let agent
      try {
        agent = await lookup(id)
      } catch {
        continue
      }
      const header = agent?.session?.header
      const rootId = header?.rootSessionId
      const child = isDelegatedChild(agent)
      const parent = child ? (rootId ?? header?.parentSession)
        : header?.delegationDepth === undefined ? rootId : undefined
      if (parent && parent !== id) {
        const root = await resolve(parent)
        if (root !== undefined) return root
      }
      const cwd = await directoryOf(agentDirectory(agent, liveDirectoryService))
      if (cwd !== undefined) return cwd
    }
    return undefined
  }
  return resolve(sessionId)
}

function failure(code, message) {
  return { ok: false, error: { code, message } }
}

function result(sessionId, workspaceRoot = '', state) {
  return {
    sessionId, available: workspaceRoot !== '', workspaceRoot, fileName: WORKSPACE_MODEL_FILE,
    fileExists: state !== undefined, enabled: state?.enabled ?? false, entries: state?.entries ?? [],
  }
}

async function readFileState(filename) {
  try {
    if (!(await fs.promises.stat(filename)).isFile()) {
      throw new Error('Workspace model routing path is not a regular file')
    }
    return parseWorkspaceModelFile(await fs.promises.readFile(filename, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return undefined
  }
}

async function renameWorkspaceFile(temporary, filename) {
  for (const retryDelay of [0, 20, 50]) {
    if (retryDelay) await delay(retryDelay)
    try {
      await fs.promises.rename(temporary, filename)
      return
    } catch (error) {
      if (process.platform !== 'win32' || !RENAME_LOCK_CODES.has(error?.code) || retryDelay === 50) {
        throw error
      }
      // Windows readers can briefly keep the destination locked. Keep the old file intact.
    }
  }
}

/**
 * Bind workspace model routing to session lookup and serialize writes per workspace.
 * @param {{ ctx?: object, logger?: { warn?: (message: string) => void },
 *   workingDirectory?: Function | { get?: Function } }} options
 * @param {Function | { get?: Function }} [options.workingDirectory] - Optional live
 *   working-directory service; otherwise read from the context service.
 * @returns {{ get: (sessionId: string) => Promise<Result | Failure>,
 *   set: (sessionId: string, config: Config) => Promise<Result | Failure>,
 *   promptForAgent: (agent: { session?: { header?: { cwd?: string } } }, workingDirectory?: Function | { get?: Function }) => string }}
 */
export function createWorkspaceModelRouting({ ctx, logger, workingDirectory } = {}) {
  const writes = new Map()
  const readPrompt = createWorkspaceRoutingReader()

  function fileFailure(code, error) {
    const message = error?.message || String(error)
    try { logger?.warn?.(`orchestrator: ${message}`) } catch { /* Diagnostics are optional. */ }
    return failure(code, message)
  }

  async function get(sessionId) {
    if (!isSessionId(sessionId)) return failure('INVALID_ARGUMENT', 'sessionId must be a non-empty string')
    const workspaceRoot = await resolveSessionWorkspaceRoot(ctx, sessionId, workingDirectory)
    if (!workspaceRoot) return result(sessionId)
    try {
      const state = await readFileState(path.join(workspaceRoot, WORKSPACE_MODEL_FILE))
      return result(sessionId, workspaceRoot, state)
    } catch (error) {
      return fileFailure('WORKSPACE_READ_FAILED', error)
    }
  }

  async function save(sessionId, workspaceRoot, config) {
    const filename = path.join(workspaceRoot, WORKSPACE_MODEL_FILE)
    const temporary = path.join(workspaceRoot, `.${WORKSPACE_MODEL_FILE}.${randomUUID()}.tmp`)
    try {
      if (!config.enabled) {
        const exists = await fs.promises.lstat(filename).catch((error) => {
          if (error?.code === 'ENOENT') return undefined
          throw error
        })
        if (!exists) return result(sessionId, workspaceRoot)
      }
      const content = formatWorkspaceModelFile(config)
      let created = false
      try {
        await fs.promises.writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' })
        created = true
        await renameWorkspaceFile(temporary, filename)
      } catch (error) {
        if (created || error?.code !== 'EEXIST') {
          await fs.promises.unlink(temporary).catch((cause) => {
            if (cause?.code !== 'ENOENT') fileFailure('WORKSPACE_CLEANUP_FAILED', cause)
          })
        }
        throw error
      }
      return result(sessionId, workspaceRoot, parseWorkspaceModelFile(content))
    } catch (error) {
      return fileFailure('WORKSPACE_WRITE_FAILED', error)
    }
  }

  async function set(sessionId, config) {
    let validated
    try {
      nonempty(sessionId, 'sessionId')
      validated = parseWorkspaceRoutingConfig(config)
    } catch (error) {
      return failure('INVALID_ARGUMENT', error.message)
    }
    const workspaceRoot = await resolveSessionWorkspaceRoot(ctx, sessionId, workingDirectory)
    if (!workspaceRoot) return failure('WORKSPACE_UNAVAILABLE', 'Session workspace is unavailable')
    const key = process.platform === 'win32' ? workspaceRoot.toLowerCase() : workspaceRoot
    const previous = writes.get(key)
    const pending = Promise.resolve(previous).then(() => save(sessionId, workspaceRoot, validated))
    writes.set(key, pending)
    try {
      return await pending
    } finally {
      if (writes.get(key) === pending) writes.delete(key)
    }
  }

  function promptForAgent(agent, explicitWorkingDirectory) {
    const serviceValue = explicitWorkingDirectory ?? workingDirectory ?? service(ctx, 'workingDirectory') ?? ctx?.workspaceDirectory
    return readPrompt(agentDirectory(agent, serviceValue))
  }

  return { get, set, promptForAgent }
}
