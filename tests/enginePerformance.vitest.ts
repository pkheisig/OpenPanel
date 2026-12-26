import { performance } from 'node:perf_hooks'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
  approximateDetectorResponse,
  buildPanelPayload,
  detectorEmission,
  detectorFilter,
  detectorLaser,
  normalizeRow,
  resetSpectralEngineForTests,
  validateBundledDataRows,
} from '../src/spectralEngine'
import type { OpenPanelAssetResolver } from '../src/module/hostServices'

const CYTPIX_CONFIGS: Record<string, string[]> = {
  cytpix_byxx: ['cytpix_byxx_BL1', 'cytpix_byxx_BL2', 'cytpix_byxx_BL3', 'cytpix_byxx_YL1', 'cytpix_byxx_YL2', 'cytpix_byxx_YL3', 'cytpix_byxx_YL4'],
  cytpix_brxx: ['cytpix_brxx_BL1', 'cytpix_brxx_BL2', 'cytpix_brxx_BL3', 'cytpix_brxx_BL4', 'cytpix_brxx_RL1', 'cytpix_brxx_RL2', 'cytpix_brxx_RL3'],
  cytpix_bv4xx: ['cytpix_bv4xx_BL1', 'cytpix_bv4xx_BL2', 'cytpix_bv4xx_BL3', 'cytpix_bv4xx_VL1', 'cytpix_bv4xx_VL2', 'cytpix_bv4xx_VL3', 'cytpix_bv4xx_VL4'],
  cytpix_bv6xx: ['cytpix_bv6xx_BL1', 'cytpix_bv6xx_BL2', 'cytpix_bv6xx_BL3', 'cytpix_bv6xx_VL1', 'cytpix_bv6xx_VL2', 'cytpix_bv6xx_VL3', 'cytpix_bv6xx_VL4', 'cytpix_bv6xx_VL5', 'cytpix_bv6xx_VL6'],
  cytpix_byrx: ['cytpix_byrx_BL1', 'cytpix_byrx_BL2', 'cytpix_byrx_BL3', 'cytpix_byrx_BL4', 'cytpix_byrx_YL1', 'cytpix_byrx_YL2', 'cytpix_byrx_YL3', 'cytpix_byrx_YL4', 'cytpix_byrx_RL1', 'cytpix_byrx_RL2', 'cytpix_byrx_RL3'],
  cytpix_byv4x: ['cytpix_byv4x_BL1', 'cytpix_byv4x_BL2', 'cytpix_byv4x_BL3', 'cytpix_byv4x_YL1', 'cytpix_byv4x_YL2', 'cytpix_byv4x_YL3', 'cytpix_byv4x_YL4', 'cytpix_byv4x_VL1', 'cytpix_byv4x_VL2', 'cytpix_byv4x_VL3', 'cytpix_byv4x_VL4'],
  cytpix_brv6x: ['cytpix_brv6x_BL1', 'cytpix_brv6x_BL2', 'cytpix_brv6x_BL3', 'cytpix_brv6x_RL1', 'cytpix_brv6x_RL2', 'cytpix_brv6x_RL3', 'cytpix_brv6x_VL1', 'cytpix_brv6x_VL2', 'cytpix_brv6x_VL3', 'cytpix_brv6x_VL4', 'cytpix_brv6x_VL5', 'cytpix_brv6x_VL6'],
  cytpix_byrv6: ['cytpix_byrv6_BL1', 'cytpix_byrv6_BL2', 'cytpix_byrv6_YL1', 'cytpix_byrv6_YL2', 'cytpix_byrv6_YL3', 'cytpix_byrv6_RL1', 'cytpix_byrv6_RL2', 'cytpix_byrv6_RL3', 'cytpix_byrv6_VL1', 'cytpix_byrv6_VL2', 'cytpix_byrv6_VL3', 'cytpix_byrv6_VL4', 'cytpix_byrv6_VL5', 'cytpix_byrv6_VL6'],
  cytpix_byrv4: ['cytpix_byrv4_BL1', 'cytpix_byrv4_BL2', 'cytpix_byrv4_BL3', 'cytpix_byrv4_YL1', 'cytpix_byrv4_YL2', 'cytpix_byrv4_YL3', 'cytpix_byrv4_YL4', 'cytpix_byrv4_RL1', 'cytpix_byrv4_RL2', 'cytpix_byrv4_RL3', 'cytpix_byrv4_VL1', 'cytpix_byrv4_VL2', 'cytpix_byrv4_VL3', 'cytpix_byrv4_VL4'],
}

const LASER_BANDPASSES: Record<string, string[]> = {
  Blue: ['530/30', '574/26', '695/40', '780/60'],
  YellowGreen: ['585/16', '620/15', '695/40', '780/60'],
  Red: ['670/14', '720/30', '780/60'],
  Violet: ['440/50', '512/25', '603/48', '660/20', '710/50', '780/60'],
}

function detectorRange(prefix: string, first: number, last: number): string[] {
  return Array.from({ length: last - first + 1 }, (_, index) => `${prefix}${first + index}-A`)
}

function createSyntheticWorkload(options?: { bl1Bandpass?: string }) {
  const lasers = [
    { name: 'UV', start: 380, step: 10 },
    { name: 'Violet', start: 420, step: 10 },
    { name: 'Blue', start: 510, step: 10 },
    { name: 'YellowGreen', start: 575, step: 10 },
    { name: 'Red', start: 660, step: 10 },
  ]
  const fluorRows = ['fluorophore,aliases,excitation_laser,nominal_wavelength,is_viability']
  const commonByLaser = new Map<string, string[]>(lasers.map((laser) => [laser.name, []]))
  const estimateRows = ['fluorophore,source_url,source_note,mapping_confidence']

  for (let i = 0; i < 180; i += 1) {
    const laser = lasers[i % lasers.length]!
    const within = Math.floor(i / lasers.length)
    const wavelength = Math.min(820, laser.start + (within % 18) * laser.step)
    const name = `SynthDye_${laser.name}_${String(i + 1).padStart(3, '0')}`
    fluorRows.push(`${name},SD${i + 1};Synth-${i + 1},${laser.name},${wavelength},FALSE`)
    if (i < 100) {
      commonByLaser.get(laser.name)!.push(name)
    } else {
      estimateRows.push(`${name},https://example.test/dye/${i + 1},synthetic estimate ${i + 1},estimated`)
    }
  }

  const conventionalRows = ['cytometer,configuration,detector,laser,description,is_scatter,common_fluorophores']
  for (const [configId, detectors] of Object.entries(CYTPIX_CONFIGS)) {
    detectors.forEach((detector, index) => {
      const code = detector.slice(configId.length + 1)
      const laser = code.startsWith('BL')
        ? 'Blue'
        : code.startsWith('YL')
          ? 'YellowGreen'
          : code.startsWith('RL')
            ? 'Red'
            : 'Violet'
      const channelIndex = Number(code.slice(2)) - 1
      const bandpasses = LASER_BANDPASSES[laser]!
      const description = code === 'BL1' && options?.bl1Bandpass
        ? options.bl1Bandpass
        : bandpasses[channelIndex % bandpasses.length]!
      const pool = commonByLaser.get(laser)!
      const assigned = [
        pool[index % pool.length]!,
        pool[(index + 3) % pool.length]!,
        pool[(index + 7) % pool.length]!,
      ].join(';')
      conventionalRows.push(`cytpix,${configId},${detector},${laser},${description},FALSE,${assigned}`)
    })
  }

  const id7000Detectors = [
    ...detectorRange('320CH', 1, 35),
    ...detectorRange('355CH', 1, 35),
    ...detectorRange('405CH', 1, 35),
    ...detectorRange('488CH', 4, 35),
    ...detectorRange('561CH', 10, 35),
    ...detectorRange('637CH', 17, 35),
  ]
  const cytometerRows = ['cytometer,detector,laser,description']
  for (const detector of detectorRange('UV', 1, 16)) cytometerRows.push(`aurora,${detector},UV,`)
  for (const detector of detectorRange('V', 1, 16)) cytometerRows.push(`aurora,${detector},Violet,`)
  for (const detector of detectorRange('B', 1, 14)) cytometerRows.push(`aurora,${detector},Blue,`)
  for (const detector of detectorRange('YG', 1, 10)) cytometerRows.push(`aurora,${detector},YellowGreen,`)
  for (const detector of detectorRange('R', 1, 8)) cytometerRows.push(`aurora,${detector},Red,`)
  for (const detector of id7000Detectors) {
    const laser = detector.startsWith('320')
      ? 'DeepUV'
      : detector.startsWith('355')
        ? 'UV'
        : detector.startsWith('405')
          ? 'Violet'
          : detector.startsWith('488')
            ? 'Blue'
            : detector.startsWith('561')
              ? 'YellowGreen'
              : 'Red'
    cytometerRows.push(`id7000,${detector},${laser},`)
  }
  for (let i = 0; i < 51; i += 1) {
    const laser = i < 10 ? 'UV' : i < 22 ? 'Violet' : i < 34 ? 'Blue' : i < 43 ? 'YellowGreen' : 'Red'
    cytometerRows.push(`xenith,FL${String(i).padStart(2, '0')}-A,${laser},`)
  }

  const files: Record<string, string> = {
    'cytometer_dictionary.csv': cytometerRows.join('\n'),
    'fluorophore_dictionary.csv': fluorRows.join('\n'),
    'conventional_detector_dictionary.csv': conventionalRows.join('\n'),
    'conventional_fluorophore_estimates.csv': estimateRows.join('\n'),
  }
  const resolver: OpenPanelAssetResolver = {
    resolveDataUrl: (filename) => `http://localhost/synthetic/${filename}`,
    loadText: async (filename) => {
      const content = files[filename]
      if (content === undefined) throw new Error(`Missing synthetic asset '${filename}'.`)
      return content
    },
  }

  return {
    resolver,
    configIds: Object.keys(CYTPIX_CONFIGS),
    id7000Detectors,
    cytpixDetectors: CYTPIX_CONFIGS.cytpix_byrv6!,
  }
}

beforeEach(() => {
  resetSpectralEngineForTests()
})

afterEach(() => {
  resetSpectralEngineForTests()
})

describe('spectral engine indexed detector dictionary performance and regression invariants', () => {
  test('preserves exact filter-response spectra, detector metadata, and validation across synthetic multi-config workloads', async () => {
    const workload = createSyntheticWorkload()
    const payload = await buildPanelPayload(
      'cytpix',
      'cytpix_byrv6',
      ['SynthDye_Blue_003', 'SynthDye_Red_030', 'SynthDye_Violet_102'],
      true,
      workload.resolver,
    )

    expect(payload.detectors).toHaveLength(14)
    expect(payload.selected).toEqual(['SynthDye_Blue_003', 'SynthDye_Red_030', 'SynthDye_Violet_102'])
    expect(payload.fluorophores.some((entry) => entry.mapping_confidence === 'curated')).toBe(true)
    expect(payload.fluorophores.some((entry) => entry.mapping_confidence === 'estimated')).toBe(true)

    // Verify exact normalized filter-response spectrum for SynthDye_Blue_003 (Blue, 510nm)
    const expectedRaw = payload.detectors.map((detector) => {
      if (detector.laser !== 'Blue') return 0
      const filter = detectorFilter('cytpix', detector.detector)
      return filter ? approximateDetectorResponse(510, filter) : 0
    })
    const expectedNormalized = normalizeRow(expectedRaw)
    payload.detectors.forEach((detector, index) => {
      expect(Number(payload.spectra[0]![detector.detector])).toBeCloseTo(expectedNormalized[index]!, 12)
    })

    // Verify indexed detector lookups match expected laser, emission, and filter metadata
    expect(detectorLaser('id7000', '488CH6-A')).toBe('Blue')
    expect(detectorLaser('id7000', '488CH6')).toBe('Blue')
    expect(detectorEmission('id7000', '488CH6-A')).toBe(530)
    expect(detectorFilter('cytpix', 'cytpix_byrv6_BL1')).toEqual({ center: 530, width: 30, type: 'bandpass' })

    // Verify switching asset resolvers rebuilds detector dictionary indexes cleanly without stale data
    const alternateWorkload = createSyntheticWorkload({ bl1Bandpass: '525/40' })
    const alternatePayload = await buildPanelPayload(
      'cytpix',
      'cytpix_byrv6',
      ['SynthDye_Blue_003'],
      true,
      alternateWorkload.resolver,
    )
    expect(alternatePayload.detectors.find((detector) => detector.detector === 'cytpix_byrv6_BL1')?.label).toBe('525/40')
    expect(detectorFilter('cytpix', 'cytpix_byrv6_BL1')).toEqual({ center: 525, width: 40, type: 'bandpass' })

    // Verify reset clears indexed dictionary lookups back to fallback behavior
    resetSpectralEngineForTests()
    expect(detectorFilter('cytpix', 'cytpix_byrv6_BL1')).toBeNull()
  })

  test('preserves conventional coverage validation errors after indexed grouping', () => {
    const headers = ['cytometer', 'configuration', 'detector', 'laser', 'description', 'is_scatter', 'common_fluorophores']
    expect(() => validateBundledDataRows('conventional_detector_dictionary.csv', [
      headers,
      ['cytpix', 'cytpix_byxx', 'cytpix_byxx_BL1', 'Blue', '530/30', 'FALSE', 'FITC'],
    ])).toThrow("configuration 'cytpix_byxx' is missing pinned detector coverage")

    expect(() => validateBundledDataRows('conventional_detector_dictionary.csv', [
      headers,
      ['cytpix', 'cytpix_byxx', 'cytpix_byxx_UNKNOWN', 'Blue', '530/30', 'FALSE', 'FITC'],
    ])).toThrow("detector 'cytpix_byxx_UNKNOWN' is not part of the pinned detector set")
  })

  test('completes representative synthetic conventional library init, config builds, and detector queries well under linear-scan budget', async () => {
    const workload = createSyntheticWorkload()

    // Warm up JIT once before measuring
    for (const configId of workload.configIds) {
      await buildPanelPayload('cytpix', configId, [], false, workload.resolver)
    }

    const initStart = performance.now()
    resetSpectralEngineForTests()
    for (const configId of workload.configIds) {
      const base = await buildPanelPayload('cytpix', configId, [], false, workload.resolver)
      const selected = base.fluorophores.slice(0, 6).map((entry) => entry.fluorophore)
      const payload = await buildPanelPayload('cytpix', configId, selected, false, workload.resolver)
      expect(payload.selected).toHaveLength(6)
    }
    const initAndConfigsMs = performance.now() - initStart

    const queryStart = performance.now()
    let resolvedCount = 0
    for (let rep = 0; rep < 20; rep += 1) {
      for (const detector of workload.id7000Detectors) {
        if (detectorLaser('id7000', detector) && detectorEmission('id7000', detector) > 0) {
          resolvedCount += 1
        }
      }
      for (const detector of workload.cytpixDetectors) {
        if (
          detectorLaser('cytpix', detector)
          && detectorEmission('cytpix', detector) > 0
          && detectorFilter('cytpix', detector)
        ) {
          resolvedCount += 1
        }
      }
    }
    const detectorQueriesMs = performance.now() - queryStart

    expect(resolvedCount).toBe(20 * (workload.id7000Detectors.length + workload.cytpixDetectors.length))
    // Baseline unindexed linear scan on this exact synthetic workload: ~731 ms (init/configs) and ~472 ms (queries).
    // Indexed lookup runs in ~10 ms and ~6 ms; generous ceilings guard against regression without CI flake.
    expect(initAndConfigsMs).toBeLessThan(250)
    expect(detectorQueriesMs).toBeLessThan(150)
  })
})
