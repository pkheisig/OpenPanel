import { fluorophoreIdentity } from './fluorophoreNames'
import type { PanelPayload } from './panelBuilderShared'

type Row = { marker: string; fluor: string }
type Channel = { id: string; name: string; marker: string; fluorophore: string }

function instrument(panel: PanelPayload) {
  return panel.configurations.find(c => c.id === panel.configuration)?.label
}

function provenance(panel: PanelPayload) {
  return {
    instrument: panel.libraries.find(l => l.id === panel.cytometer)?.label,
    cytometer: panel.cytometer,
    configuration: panel.configuration,
    mode: panel.measurement_mode,
    response: panel.response_provenance.class,
    reference: panel.response_provenance.source,
    version: panel.response_provenance.version,
  }
}

function validLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && value.trim() === value && !/[<>\p{Cc}\p{Cs}\uFFFD]/u.test(value)
    && !['__proto__', 'prototype', 'constructor'].includes(value)
}

export function checkPanel(panel: PanelPayload, rows: Row[]) {
  const issues: string[] = []
  const channels: Channel[] = []
  const byName = new Map(panel.fluorophores.map(info => [info.fluorophore, info]))
  const detectors = new Set(panel.detectors.map(d => d.detector))
  const ids = new Set<string>()
  const assigned = new Map<string, string>()
  if (!instrument(panel) || !panel.libraries.some(l => l.id === panel.cytometer)) issues.push('Unknown instrument configuration')
  if (!rows.length) issues.push('Select a fluorophore')
  if (rows.length > panel.max_panel_size) issues.push('Too many channels')
  for (const { fluor, marker } of rows) {
    const info = byName.get(fluor)
    if (!info || !detectors.has(info.peak_detector)) {
      issues.push(`${fluor} has no detector`)
      continue
    }
    const id = fluorophoreIdentity(fluor)
    if (!id || ids.has(id)) issues.push(`Duplicate fluorophore · ${fluor}`)
    ids.add(id)
    if (!validLabel(marker)) issues.push(marker ? `Invalid marker · ${fluor}` : `Missing marker · ${fluor}`)
    // Spectral outputs represent unmixed components. Peak detectors need not be unique.
    // The conventional dictionary qualifies reused labels with an internal
    // instrument or configuration prefix (e.g. macsquant_analyzer10_B1).
    const detector = panel.response_provenance?.class === 'synthetic_filter_proxy'
      ? info.peak_detector.slice(info.peak_detector.lastIndexOf('_') + 1)
      : info.peak_detector
    const name = panel.measurement_mode === 'spectral' ? fluor : detector
    if (![name, id, fluor].every(validLabel)) issues.push(`Invalid channel · ${fluor}`)
    const previous = assigned.get(name)
    if (previous && previous !== fluor) issues.push(`${name} shared by ${previous} and ${fluor}`)
    assigned.set(name, fluor)
    channels.push({ id, name, marker, fluorophore: fluor })
  }
  if (rows.length) {
    if (rows.length !== panel.selected.length || rows.some(({ fluor }, i) => fluor !== panel.selected[i])) {
      if (!issues.length) issues.push('Channel assignments unavailable')
    } else if (panel.collinearity?.status === 'rank_deficient') {
      issues.push('Dependent response signatures')
    } else if (panel.collinearity?.status === 'invalid') {
      issues.push('Invalid response signatures')
    }
  }
  return { issues, channels }
}

export function exportSuitePanel(panel: PanelPayload, rows: Row[], viaOpenGate = false) {
  const { issues, channels } = checkPanel(panel, rows)
  if (issues.length) throw new Error(issues[0])
  return {
    format: 'opensuite', version: 1, source: 'OpenPanel', kind: 'panel',
    provenance: {
      ...provenance(panel),
      ...(viaOpenGate ? { importedFrom: 'OpenPanel', via: 'OpenGate' } : {}),
    },
    payload: { instrument: instrument(panel), channels },
  }
}

function record(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function matches(value: unknown, expected: Record<string, unknown>) {
  return record(value, Object.keys(expected)) && Object.entries(expected).every(([key, field]) => value[key] === field)
}

// Accept the OpenPanel profile only. Never silently remap foreign channels or discard metadata.
export function readSuitePanel(text: string, panel: PanelPayload) {
  let file: unknown
  try { file = JSON.parse(text) } catch { throw new Error('Invalid OpenSuite JSON.') }
  if (!record(file, ['format', 'version', 'kind', 'source', 'provenance', 'payload'])
    || file.format !== 'opensuite' || file.version !== 1 || file.kind !== 'panel' || (file.source !== 'OpenPanel' && file.source !== 'OpenGate')
    || !record(file.payload, ['instrument', 'channels'])) throw new Error('Expected an OpenPanel OpenSuite v1 panel.')
  const { channels } = file.payload
  const reference = provenance(panel)
  const returned = { ...reference, importedFrom: 'OpenPanel' }
  const viaOpenGate = matches(file.provenance, { ...returned, via: 'OpenGate' })
  const validSource = file.source === 'OpenGate'
    ? matches(file.provenance, returned) || viaOpenGate
    : matches(file.provenance, reference) || viaOpenGate
  if (file.payload.instrument !== instrument(panel) || !validSource) {
    throw new Error('Instrument configuration or response library differs.')
  }
  if (!Array.isArray(channels) || !channels.length || channels.length > panel.max_panel_size) {
    throw new Error('Invalid channel count.')
  }
  const rows = channels.map((channel: unknown, index) => {
    if (!record(channel, ['id', 'name', 'marker', 'fluorophore'])
      || !validLabel(channel.marker) || !validLabel(channel.fluorophore)
      || !validLabel(channel.id) || !validLabel(channel.name)) throw new Error(`Invalid channel ${index + 1}.`)
    return { marker: channel.marker, fluor: channel.fluorophore }
  })
  return {
    rows,
    viaOpenGate: file.source === 'OpenGate' || viaOpenGate,
    validate(next: PanelPayload) {
      const expected = exportSuitePanel(next, rows)
      if (expected.payload.channels.some((channel, i) => !matches(channels[i], channel))) {
        throw new Error('Channel assignment differs from the selected instrument.')
      }
    },
  }
}
