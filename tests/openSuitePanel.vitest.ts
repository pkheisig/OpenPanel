import { beforeAll, expect, test } from 'vitest'
import { mockBundledData } from './helpers'
import conventionalFixture from './fixtures/conventional.opensuite.json'
import fixture from './fixtures/panel.opensuite.json'
import { buildPanelPayload } from '../src/spectralEngine'
import { checkPanel, exportSuitePanel, readSuitePanel } from '../src/openSuitePanel'

beforeAll(mockBundledData)
const rows = fixture.payload.channels.map(c => ({ fluor: c.fluorophore, marker: c.marker }))
const aurora = () => buildPanelPayload('aurora', '5l_uv_v_b_yg_r', rows.map(row => row.fluor), true)

test('matches the transfer fixture and preserves Unicode labels', async () => {
  const panel = await aurora()
  expect(exportSuitePanel(panel, rows)).toEqual(fixture)
  const labeled = rows.map(row => ({ ...row, marker: row.marker + ' β / α' }))
  const file = exportSuitePanel(panel, labeled)
  const result = readSuitePanel(JSON.stringify(file), panel)
  result.validate(panel)
  expect(result.rows).toEqual(labeled)
})

test('rejects invalid envelopes, assignments and resource violations', async () => {
  const panel = await aurora()
  const { payload, provenance } = fixture
  const [first, second] = payload.channels
  const read = (file: unknown) => readSuitePanel(JSON.stringify(file), panel).validate(panel)
  for (const patch of [
    { version: 2 }, { kind: 'figure' }, { source: 'other' }, { format: 1 }, { extra: 'unexpected' },
    { provenance: { ...provenance, mode: 'conventional' } }, { payload: { ...payload, instrument: 'unknown' } },
    ...[[], [null], Array(65).fill(first), [first, first], ...[
      { id: second.id }, { name: 'wrong' }, { marker: '' }, { marker: 'a'.repeat(257) },
      { marker: 'x\u0000' }, { fluorophore: 'unknown' }, { marker: 2 }, { script: 'anything' },
    ].map(fields => [{ ...first, ...fields }, second])].map(channels => ({ payload: { ...payload, channels } })),
  ]) expect(() => read({ ...fixture, ...patch })).toThrow()
  expect(() => readSuitePanel('{"format":', panel)).toThrow('Invalid OpenSuite JSON')
  expect(() => readSuitePanel(JSON.stringify(fixture), { ...panel, configuration: '3l_v_b_r' })).toThrow('configuration')
  for (const marker of ['CD3<low', 'high>', 'constructor', 'prototype', '__proto__']) {
    expect(() => exportSuitePanel(panel, [{ ...rows[0], marker }, rows[1]])).toThrow('Invalid marker')
  }
  expect(checkPanel({ ...panel, detectors: [] }, rows).issues[0]).toMatch(/no detector/)
  expect(checkPanel(panel, [rows[0], rows[0]]).issues).toContainEqual(expect.stringMatching(/Duplicate/))
})

test('distinguishes conventional channel conflicts from shared spectral peaks', async () => {
  const panel = await aurora()
  const shared = panel.fluorophores.map(info => ({ ...info, peak_detector: panel.detectors[0].detector }))
  expect(checkPanel({ ...panel, fluorophores: shared }, rows).issues).toEqual([])
  expect(checkPanel({ ...panel, collinearity: { ...panel.collinearity!, status: 'rank_deficient' } }, rows).issues).toContain('Dependent response signatures')
  const conventional = await buildPanelPayload('fortessa', 'fortessa_4l')
  const [a, b] = conventional.fluorophores.filter(f => f.peak_detector === conventional.fluorophores[0].peak_detector)
  const conflict = [a, b].map((info, i) => ({ fluor: info.fluorophore, marker: 'Marker ' + i }))
  expect(() => exportSuitePanel(conventional, conflict)).toThrow('shared by')
  const single = await buildPanelPayload('fortessa', 'fortessa_4l', [a.fluorophore])
  const file = exportSuitePanel(single, conflict.slice(0, 1))
  expect(file.payload.channels[0].name).toBe(a.peak_detector)
  expect(file.provenance.response).toBe('synthetic_filter_proxy')
  readSuitePanel(JSON.stringify(file), single).validate(single)
})

test('uses instrument channel names for conventional OpenGate exchange', async () => {
  const panel = await buildPanelPayload('macsquant', 'macsquant_analyzer10', ['FITC', 'APC'], true)
  const handoff = readSuitePanel(JSON.stringify(conventionalFixture), panel)
  handoff.validate(panel)
  expect(exportSuitePanel(panel, handoff.rows)).toEqual(conventionalFixture)
  expect(panel.peak_detectors).toEqual(['macsquant_analyzer10_B1', 'macsquant_analyzer10_R1'])
  expect(conventionalFixture.payload.channels.map(c => c.name)).toEqual(['B1', 'R1'])
})

test.each([
  ['rank_deficient', 'Dependent response signatures'],
  ['invalid', 'Invalid response signatures'],
] as const)('reports %s responses while markers are incomplete', async (status, message) => {
  const panel = await aurora()
  const current = { ...panel, collinearity: { ...panel.collinearity!, status } }
  const incomplete = [{ ...rows[0], marker: '' }, rows[1]]
  expect(checkPanel(current, incomplete).issues).toEqual([`Missing marker · ${rows[0].fluor}`, message])
  expect(checkPanel(current, incomplete.slice(1)).issues).not.toContain(message)
})
