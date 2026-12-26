import { openDB } from 'idb'
import { readLocalStorage, removeLocalStorage, writeLocalStorage } from './browserStorage'
import {
  canonicalizeFluorophoreName,
  fluorophoreIdentity,
  normalizeFluorophoreToken,
  resolveBundledFluorophoreKey,
} from './fluorophoreNames'
import {
  responseMeasurementModeForCytometer,
  responseProvenanceForPayload,
  responseProvenanceMatchesPayload,
  WIZARD_SCORING_VERSION,
} from './panelBuilderShared'
import type { TabId } from './panelBuilderShared'
import { createOpenSuiteProvenance, inspectOpenPanelProjectProvenance, inspectOpenSuiteProvenance, openPanelProjectPayload, ProvenanceValidationError, type OpenSuiteProvenance } from './provenance'
import type {
  AntigenDensity,
  WizardPanelResult,
  WizardProjectState,
  WizardResponseContext,
  WizardResults,
} from './panelWizardEngine'

export const PROJECT_FILE_KIND = 'OpenPanel project'
export const PROJECT_FILE_VERSION = 1
export const DEFAULT_PLOT_SCALE = 80
export const MIN_PLOT_SCALE = 40
export const MAX_PLOT_SCALE = 180

export const PROJECT_RESOURCE_LIMITS = {
  maxProjectFileBytes: 5 * 1024 * 1024,
  maxStringLength: 8192,
  maxArrayItems: 4096,
  maxObjectEntries: 4096,
  maxResourceNodes: 100000,
  maxSlots: 256,
  maxMarkers: 256,
  maxCytometerPanels: 64,
  maxWizardMarkers: 256,
  maxCoexpressionEntries: 16384,
  maxWizardResultRows: 512,
  maxWizardAlternatives: 512,
} as const

const MAX_PROJECT_NESTING_DEPTH = 256

export class ProjectResourceLimitError extends Error {
  rawValue?: Record<string, unknown>

  constructor(message: string) {
    super(message)
    this.name = 'ProjectResourceLimitError'
  }
}

export class ProjectValidationError extends Error {
  rawValue?: Record<string, unknown>

  constructor(message: string) {
    super(message)
    this.name = 'ProjectValidationError'
  }
}

function attachRawProjectValue(
  error: ProjectResourceLimitError | ProjectValidationError,
  rawValue: Record<string, unknown>,
): void {
  Object.defineProperty(error, 'rawValue', {
    configurable: true,
    enumerable: false,
    value: rawValue,
    writable: true,
  })
}

export type CytometerPanelState = {
  configuration: string
  slots: string[]
  markers: Record<number, string>
  wizard: WizardProjectState | null
}

export type OpenPanelProject = {
  kind: typeof PROJECT_FILE_KIND
  version: typeof PROJECT_FILE_VERSION
  savedAt: string
  cytometer: string
  configuration: string
  slots: string[]
  markers: Record<number, string>
  tab: TabId
  theme: 'light' | 'dark'
  sidebarWidth: number
  sidebarCollapsed: boolean
  plotScale: number
  plotScaleMode: 'fit-width'
  wizard: WizardProjectState | null
  cytometerPanels: Record<string, CytometerPanelState>
  provenance?: OpenSuiteProvenance
  viaOpenGate?: boolean
}

export type ProjectState = Omit<OpenPanelProject, 'kind' | 'version' | 'savedAt'>

export type StoredPanelProject = {
  id: string
  name: string
  createdAt: string
  updatedAt: string
  archivedAt?: string
  state: ProjectState
  loadError?: string
}

const DATABASE_NAME = 'openpanel'
const DATABASE_VERSION = 1
const PROJECT_STORE = 'projects'
const ACTIVE_PROJECT_KEY = 'active'
const LEGACY_STORAGE_KEY = 'openpanel.panel-builder.state.v1'
const PANEL_KEY_PREFIX = 'panel:'
const PANEL_LIBRARY_STORAGE_KEY = 'openpanel.panel-library.v1'
const ACTIVE_PANEL_ID_STORAGE_KEY = 'openpanel.active-panel-id'

async function database() {
  return openDB(DATABASE_NAME, DATABASE_VERSION, {
    upgrade(db) {
      if (!db.objectStoreNames.contains(PROJECT_STORE)) db.createObjectStore(PROJECT_STORE)
    },
  })
}

function scalar(value: unknown): unknown {
  let current = value
  while (Array.isArray(current) && current.length === 1) current = current[0]
  return current
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isAntigenDensity(value: unknown): value is AntigenDensity {
  return value === 'low' || value === 'medium' || value === 'high'
}

function utf8ByteLength(text: string): number {
  return typeof TextEncoder === 'undefined' ? new Blob([text]).size : new TextEncoder().encode(text).byteLength
}

export function assertProjectTextWithinLimit(text: string): void {
  if (utf8ByteLength(text) > PROJECT_RESOURCE_LIMITS.maxProjectFileBytes) {
    throw new ProjectResourceLimitError(
      `OpenPanel project is too large. Maximum size is ${PROJECT_RESOURCE_LIMITS.maxProjectFileBytes / (1024 * 1024)} MB.`,
    )
  }
}

type ResourceTraversalState = { nodes: number }

function assertProjectResourceTree(
  value: unknown,
  path = 'project',
  ancestors = new WeakSet<object>(),
  seenObjects = new WeakSet<object>(),
  traversal: ResourceTraversalState = { nodes: 0 },
  depth = 0,
): void {
  if (depth > MAX_PROJECT_NESTING_DEPTH) {
    throw new ProjectResourceLimitError(`${path} exceeds the maximum nesting depth of ${MAX_PROJECT_NESTING_DEPTH}.`)
  }
  const objectValue = value !== null && typeof value === 'object' ? value : undefined
  if (objectValue) {
    if (ancestors.has(objectValue)) {
      throw new ProjectValidationError(`${path} contains a circular reference.`)
    }
    if (seenObjects.has(objectValue)) return
    seenObjects.add(objectValue)
    ancestors.add(objectValue)
  }
  try {
    traversal.nodes += 1
    if (traversal.nodes > PROJECT_RESOURCE_LIMITS.maxResourceNodes) {
      throw new ProjectResourceLimitError(`OpenPanel project contains too many nested values near ${path}.`)
    }
    if (typeof value === 'string') {
      if (value.length > PROJECT_RESOURCE_LIMITS.maxStringLength) {
        throw new ProjectResourceLimitError(`${path} exceeds the maximum string length.`)
      }
      return
    }
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) {
      if (value.length > PROJECT_RESOURCE_LIMITS.maxArrayItems) {
        throw new ProjectResourceLimitError(`${path} contains too many items.`)
      }
      value.forEach((item, index) => assertProjectResourceTree(item, `${path}[${index}]`, ancestors, seenObjects, traversal, depth + 1))
      return
    }
    const record = value as Record<string, unknown>
    const entries = Object.entries(record)
    const objectLimit = path.endsWith('.coexpression')
      ? PROJECT_RESOURCE_LIMITS.maxCoexpressionEntries
      : PROJECT_RESOURCE_LIMITS.maxObjectEntries
    if (entries.length > objectLimit) {
      throw new ProjectResourceLimitError(`${path} contains too many entries.`)
    }
    entries.forEach(([key, item]) => assertProjectResourceTree(item, `${path}.${key}`, ancestors, seenObjects, traversal, depth + 1))
  } finally {
    if (objectValue) ancestors.delete(objectValue)
  }
}

function assertArrayLimit(value: unknown, limit: number, label: string): void {
  if (Array.isArray(value) && value.length > limit) {
    throw new ProjectResourceLimitError(`${label} contains ${value.length} items; maximum is ${limit}.`)
  }
}

function assertRecordLimit(value: unknown, limit: number, label: string): void {
  if (isRecord(value) && Object.keys(value).length > limit) {
    throw new ProjectResourceLimitError(`${label} contains ${Object.keys(value).length} entries; maximum is ${limit}.`)
  }
}

function assertMarkerKeys(value: unknown, path: string): void {
  if (!isRecord(value)) return
  const invalidKey = Object.keys(value)
    .find((key) => !/^(0|[1-9]\d*)$/.test(key) || !Number.isSafeInteger(Number(key)))
  if (invalidKey !== undefined) {
    throw new ProjectValidationError(
      `${path} contains invalid marker slot ${JSON.stringify(invalidKey)}. Marker slots must be nonnegative integers.`,
    )
  }
}

function assertWizardResourceLimits(value: unknown, path: string, rejectOversizedResults = true): void {
  if (!isRecord(value)) return
  assertArrayLimit(value.markers, PROJECT_RESOURCE_LIMITS.maxWizardMarkers, `${path}.markers`)
  assertRecordLimit(value.coexpression, PROJECT_RESOURCE_LIMITS.maxCoexpressionEntries, `${path}.coexpression`)
  const desiredSize = Number(value.desiredSize)
  if (Number.isFinite(desiredSize) && desiredSize > PROJECT_RESOURCE_LIMITS.maxSlots) {
    throw new ProjectResourceLimitError(
      `${path}.desiredSize exceeds the maximum of ${PROJECT_RESOURCE_LIMITS.maxSlots}.`,
    )
  }
  if (!rejectOversizedResults || !isRecord(value.results)) return
  for (const [resultName, result] of [['recommended', value.results.recommended], ['bestFit', value.results.bestFit]] as const) {
    if (!isRecord(result)) continue
    assertArrayLimit(result.rows, PROJECT_RESOURCE_LIMITS.maxWizardResultRows, `${path}.results.${resultName}.rows`)
    assertArrayLimit(result.alternatives, PROJECT_RESOURCE_LIMITS.maxWizardAlternatives, `${path}.results.${resultName}.alternatives`)
  }
}

function assertPanelStateResourceLimits(
  value: unknown,
  path: string,
  rejectOversizedResults = true,
  validateMarkerKeys = true,
): void {
  if (!isRecord(value)) return
  assertArrayLimit(value.slots, PROJECT_RESOURCE_LIMITS.maxSlots, `${path}.slots`)
  assertRecordLimit(value.markers, PROJECT_RESOURCE_LIMITS.maxMarkers, `${path}.markers`)
  if (validateMarkerKeys) assertMarkerKeys(value.markers, `${path}.markers`)
  assertWizardResourceLimits(value.wizard, `${path}.wizard`, rejectOversizedResults)
}

function assertProjectResourceLimits(
  value: unknown,
  rejectOversizedWizardResults = true,
  traverseResourceTree = true,
  validateMarkerKeys = true,
): void {
  if (traverseResourceTree) assertProjectResourceTree(value)
  if (!isRecord(value)) return
  assertArrayLimit(value.slots, PROJECT_RESOURCE_LIMITS.maxSlots, 'project.slots')
  assertRecordLimit(value.markers, PROJECT_RESOURCE_LIMITS.maxMarkers, 'project.markers')
  if (validateMarkerKeys) assertMarkerKeys(value.markers, 'project.markers')
  assertRecordLimit(value.cytometerPanels, PROJECT_RESOURCE_LIMITS.maxCytometerPanels, 'project.cytometerPanels')
  assertWizardResourceLimits(value.wizard, 'project.wizard', rejectOversizedWizardResults)
  if (isRecord(value.cytometerPanels)) {
    Object.entries(value.cytometerPanels).forEach(([key, panel]) => assertPanelStateResourceLimits(
      panel,
      `project.cytometerPanels.${key}`,
      rejectOversizedWizardResults,
      validateMarkerKeys,
    ))
  }
}

export function normalizeWizardPanelResult(value: unknown): WizardPanelResult | null {
  if (!isRecord(value)) return null
  if (value.kind !== 'recommended' && value.kind !== 'best-fit') return null
  if (!Array.isArray(value.rows) || !Array.isArray(value.alternatives)) return null
  try {
    assertArrayLimit(value.rows, PROJECT_RESOURCE_LIMITS.maxWizardResultRows, 'wizard result rows')
    assertArrayLimit(value.alternatives, PROJECT_RESOURCE_LIMITS.maxWizardAlternatives, 'wizard result alternatives')
  } catch (error) {
    if (error instanceof ProjectResourceLimitError) return null
    throw error
  }
  const validRows = value.rows.every((row) => (
    isRecord(row)
    && typeof row.markerId === 'string'
    && typeof row.markerName === 'string'
    && typeof row.slotIndex === 'number'
    && (isAntigenDensity(row.antigenDensity) || isAntigenDensity(row.frequency))
    && typeof row.fluorophore === 'string'
  ))
  const validAlternatives = value.alternatives.every((row) => (
    isRecord(row) && typeof row.fluorophore === 'string'
  ))
  if (!validRows || !validAlternatives) return null

  return {
    ...value,
    rows: value.rows.map((row) => {
      const record = row as Record<string, unknown>
      const current = { ...record }
      delete current.frequency
      return {
        ...current,
        antigenDensity: isAntigenDensity(record.antigenDensity)
          ? record.antigenDensity
          : record.frequency as AntigenDensity,
      }
    }),
  } as unknown as WizardPanelResult
}

function isWizardResponseContext(value: unknown): value is WizardResponseContext {
  return isRecord(value)
    && typeof value.cytometer === 'string'
    && typeof value.configuration === 'string'
    && (value.measurement_mode === 'spectral' || value.measurement_mode === 'conventional')
}

export function normalizeWizardResults(
  value: unknown,
  expectedContext?: WizardResponseContext,
): WizardResults | null {
  if (!isRecord(value)) return null
  if (value.scoring_version !== WIZARD_SCORING_VERSION) return null
  const responseContext = value.response_context
  if (!isWizardResponseContext(responseContext)) return null
  if (!responseProvenanceMatchesPayload(
    responseContext.cytometer,
    responseContext.measurement_mode,
    value.response_provenance,
  )) return null
  if (expectedContext && (
    responseContext.cytometer !== expectedContext.cytometer
    || responseContext.configuration !== expectedContext.configuration
    || responseContext.measurement_mode !== expectedContext.measurement_mode
  )) return null
  const recommended = normalizeWizardPanelResult(value.recommended)
  const bestFit = normalizeWizardPanelResult(value.bestFit)
  return recommended && bestFit
    ? {
      scoring_version: WIZARD_SCORING_VERSION,
      response_provenance: responseProvenanceForPayload(
        responseContext.cytometer,
        responseContext.measurement_mode,
        value.response_provenance,
      ),
      response_context: responseContext,
      recommended,
      bestFit,
    }
    : null
}

function normalizeWizardState(
  value: unknown,
  expectedContext?: WizardResponseContext,
): WizardProjectState | null {
  if (!isRecord(value) || !Array.isArray(value.markers)) return null
  const markers = value.markers
    .filter(isRecord)
    .map((marker, index) => ({
      id: typeof marker.id === 'string' && marker.id ? marker.id : `marker-${index}`,
      slotIndex: Number.isFinite(Number(marker.slotIndex)) ? Math.max(0, Math.round(Number(marker.slotIndex))) : index,
      name: typeof marker.name === 'string' ? marker.name : '',
      antigenDensity: isAntigenDensity(marker.antigenDensity)
        ? marker.antigenDensity
        : isAntigenDensity(marker.frequency) ? marker.frequency : 'medium',
      currentFluorophore: typeof marker.currentFluorophore === 'string'
        ? canonicalizeFluorophoreName(marker.currentFluorophore)
        : '',
    }))
  if (markers.length === 0) return null

  const rawCoexpression = isRecord(value.coexpression) ? value.coexpression : {}
  const coexpression = Object.fromEntries(
    Object.entries(rawCoexpression)
      .map(([key, level]) => [key, Number(level)] as const)
      .filter(([, level]) => Number.isInteger(level) && level >= 0 && level <= 4),
  ) as WizardProjectState['coexpression']
  const rawContext = isRecord(value.coexpressionContext) ? value.coexpressionContext : null
  const coexpressionContext = rawContext
    && (rawContext.species === 'human' || rawContext.species === 'mouse')
    && ['peripheral-blood', 'pbmc', 'bone-marrow', 'spleen', 'tumor'].includes(String(rawContext.tissue))
    && ['all', 't-cells', 'b-cells', 'nk-cells', 'myeloid', 'tumor-stroma'].includes(String(rawContext.population))
    && ['baseline', 'inflammatory', 'tumor'].includes(String(rawContext.condition))
    ? rawContext as WizardProjectState['coexpressionContext']
    : undefined
  const rawResults = normalizeWizardResults(value.results, expectedContext)
  const resultsInvalidated = value.resultsInvalidated === true || (isRecord(value.results) && rawResults === null)
  if (import.meta.env.DEV && isRecord(value.results) && rawResults === null) {
    const rawProvenance = isRecord(value.results.response_provenance)
      ? value.results.response_provenance
      : undefined
    console.info('OpenPanel discarded incompatible Wizard results during restore.', {
      scoringVersion: value.results.scoring_version,
      provenanceVersion: rawProvenance?.version,
    })
  }
  const activeTab = value.activeTab === 'coexpression' || value.activeTab === 'recommendations'
    ? value.activeTab
    : 'frequency'
  const resultMode = value.resultMode === 'bestFit' ? 'bestFit' : 'recommended'
  const allowedSorts = new Set(['recommended', 'spectral', 'availability', 'similarity', 'complexity', 'marker'])
  const resultSort = typeof value.resultSort === 'string' && allowedSorts.has(value.resultSort)
    ? value.resultSort as WizardProjectState['resultSort']
    : 'recommended'

  return {
    desiredSize: Math.max(1, Math.round(Number(value.desiredSize) || markers.length)),
    markers,
    coexpression,
    ...(value.coexpressionScale === 5 ? { coexpressionScale: 5 as const } : {}),
    ...(coexpressionContext ? { coexpressionContext } : {}),
    coexpressionVisited: value.coexpressionVisited === true,
    coexpressionCompleted: value.coexpressionCompleted === true,
    ...(typeof value.inputsChanged === 'boolean' ? { inputsChanged: value.inputsChanged } : {}),
    ...(resultsInvalidated ? { resultsInvalidated: true } : {}),
    activeTab,
    results: rawResults,
    resultMode,
    resultSort,
  }
}

function normalizeProjectSlot(value: unknown): string {
  return canonicalizeFluorophoreName(String(scalar(value) ?? '')).trim()
}

function projectSlotIdentity(value: string): string { return fluorophoreIdentity(value) }

export function alignWizardFluorophores(
  wizard: WizardProjectState | null,
  slots: string[],
  availableFluorophores = slots,
  invalidateUnalignedResults = false,
): WizardProjectState | null {
  if (!wizard) return null
  const canonicalByToken = new Map<string, string>()
  const canonicalByBundledKey = new Map<string, string>()
  availableFluorophores.filter(Boolean).forEach((fluorophore) => {
    const canonical = canonicalizeFluorophoreName(fluorophore).trim()
    const token = normalizeFluorophoreToken(canonical)
    if (token) canonicalByToken.set(token, fluorophore)
    const bundledKey = resolveBundledFluorophoreKey(canonical)
    if (bundledKey && !canonicalByBundledKey.has(bundledKey)) {
      canonicalByBundledKey.set(bundledKey, fluorophore)
    }
  })
  const resolveCanonical = (value: string): string | undefined => {
    const requested = canonicalizeFluorophoreName(value).trim()
    return canonicalByToken.get(normalizeFluorophoreToken(requested))
      ?? canonicalByBundledKey.get(resolveBundledFluorophoreKey(requested) ?? '')
  }
  const alignResult = (result: WizardPanelResult): { result: WizardPanelResult; hasUnalignedFluorophore: boolean } => {
    let hasUnalignedFluorophore = false
    const alignValue = (value: string): string => {
      if (!value.trim()) return value
      const canonical = resolveCanonical(value)
      if (!canonical) hasUnalignedFluorophore = true
      return canonical ?? value
    }
    return {
      result: {
        ...result,
        rows: result.rows.map((row) => ({
          ...row,
          fluorophore: alignValue(row.fluorophore),
          ...(typeof row.closestFluorophore === 'string'
            ? { closestFluorophore: alignValue(row.closestFluorophore) }
            : {}),
        })),
        alternatives: result.alternatives.map((row) => ({
          ...row,
          fluorophore: alignValue(row.fluorophore),
          ...(typeof row.closestFluorophore === 'string'
            ? { closestFluorophore: alignValue(row.closestFluorophore) }
            : {}),
        })),
      },
      hasUnalignedFluorophore,
    }
  }
  const alignedResults = wizard.results
    ? (() => {
      const recommended = alignResult(wizard.results.recommended)
      const bestFit = alignResult(wizard.results.bestFit)
      return invalidateUnalignedResults
        && (recommended.hasUnalignedFluorophore || bestFit.hasUnalignedFluorophore)
        ? null
        : { ...wizard.results, recommended: recommended.result, bestFit: bestFit.result }
    })()
    : null
  return {
    ...wizard,
    markers: wizard.markers.map((marker) => {
      const canonical = resolveCanonical(marker.currentFluorophore)
      return canonical ? { ...marker, currentFluorophore: canonical } : marker
    }),
    results: alignedResults,
    ...(wizard.results && !alignedResults ? { resultsInvalidated: true } : {}),
  }
}

function assertNoDuplicateSlots(value: Record<string, unknown>): void {
  const check = (slots: unknown, path: string) => {
    if (!Array.isArray(slots)) return
    const firstIndexByFluorophore = new Map<string, number>()
    slots.forEach((slot, index) => {
      const fluorophore = normalizeProjectSlot(slot)
      if (!fluorophore) return
      const identity = projectSlotIdentity(fluorophore)
      const firstIndex = firstIndexByFluorophore.get(identity)
      if (firstIndex !== undefined) {
        throw new ProjectValidationError(
          `OpenPanel project contains duplicate fluorophore ${JSON.stringify(fluorophore)} at ${path}[${index}] (first used at ${path}[${firstIndex}]).`,
        )
      }
      firstIndexByFluorophore.set(identity, index)
    })
  }

  check(value.slots, 'project.slots')
  if (isRecord(value.cytometerPanels)) {
    Object.entries(value.cytometerPanels).forEach(([key, panel]) => {
      if (isRecord(panel)) check(panel.slots, `project.cytometerPanels.${key}.slots`)
    })
  }
}

function normalizeSlots(value: unknown, dedupe = true): string[] {
  if (!Array.isArray(value)) return Array(18).fill('')
  const seen = new Set<string>()
  return value.map((slot) => {
    const fluorophore = normalizeProjectSlot(slot)
    const identity = projectSlotIdentity(fluorophore)
    if (!fluorophore || (dedupe && seen.has(identity))) return ''
    seen.add(identity)
    return fluorophore
  })
}

function normalizeMarkers(value: unknown): Record<number, string> {
  const rawMarkers = isRecord(value) ? value : {}
  return Object.fromEntries(
    Object.entries(rawMarkers).map(([key, marker]) => [Number(key), String(scalar(marker) ?? '')]),
  )
}

function normalizeCytometerPanel(
  value: unknown,
  fallbackConfiguration: string,
  cytometer: string,
  dedupeSlots = true,
): CytometerPanelState | null {
  if (!isRecord(value)) return null
  const configuration = scalar(value.configuration)
  const effectiveConfiguration = typeof configuration === 'string' && configuration
    ? configuration
    : fallbackConfiguration
  const expectedContext = {
    cytometer,
    configuration: effectiveConfiguration,
    measurement_mode: responseMeasurementModeForCytometer(cytometer),
  }
  const slots = normalizeSlots(value.slots, dedupeSlots)
  const wizard = normalizeWizardState(value.wizard, expectedContext)
  return {
    configuration: effectiveConfiguration,
    slots,
    markers: normalizeMarkers(value.markers),
    wizard: alignWizardFluorophores(wizard, slots),
  }
}

export function serializeProject(state: ProjectState): string {
  assertNoDuplicateSlots(state as unknown as Record<string, unknown>)
  const normalizedState = normalizeState(state as unknown as Record<string, unknown>, true, true, true, false)
  assertProjectResourceLimits(normalizedState)
  const serialized = serializeNormalizedProject(normalizedState)
  assertProjectTextWithinLimit(serialized)
  return serialized
}

function serializeNormalizedProject(normalizedState: ProjectState): string {
  const payload: Omit<OpenPanelProject, 'provenance'> = {
    kind: PROJECT_FILE_KIND,
    version: PROJECT_FILE_VERSION,
    savedAt: new Date().toISOString(),
    ...normalizedState,
    markers: Object.fromEntries(Object.entries(normalizedState.markers).map(([key, value]) => [Number(key), String(value)])),
  }
  delete (payload as Record<string, unknown>).provenance
  const prior = normalizedState.provenance
  const original = (prior?.extensions?.openpanel?.originalProvenance as OpenSuiteProvenance | undefined) ?? prior
  const provenance = createOpenSuiteProvenance({
    artifactType: 'openpanel-project',
    artifactName: 'Save OpenPanel project',
    payload: openPanelProjectPayload(payload),
    configurationId: `${payload.cytometer}:${payload.configuration}`,
    parents: prior ? [{ id: prior.artifact.id, type: prior.artifact.type, sha256: prior.artifact.checksum.digest }] : undefined,
    originalProvenance: original,
    responseProvenance: {
      ...(normalizedState.wizard ? { wizard: 'panel-builder' } : {}),
    },
  })
  const project: OpenPanelProject = { ...payload, provenance }
  return `${JSON.stringify(project, null, 2)}\n`
}

function projectStateFromSerialized(serialized: string): ProjectState {
  const project = JSON.parse(serialized) as Record<string, unknown>
  delete project.kind
  delete project.version
  delete project.savedAt
  return project as ProjectState
}

function normalizeState(
  value: Record<string, unknown>,
  traverseResourceTree = true,
  dedupeSlots = true,
  validateMarkerKeys = true,
  verifyProvenance = true,
): ProjectState {
  assertProjectResourceLimits(value, false, traverseResourceTree, validateMarkerKeys)
  const savedTab = scalar(value.tab)
  const tab = savedTab === 'similarity' || savedTab === 'signatures' ? savedTab : 'panel'
  const theme = scalar(value.theme) === 'dark' ? 'dark' : 'light'
  const savedCytometer = scalar(value.cytometer)
  const savedConfiguration = scalar(value.configuration)
  const cytometer = typeof savedCytometer === 'string' ? savedCytometer : 'aurora'
  const configuration = typeof savedConfiguration === 'string' ? savedConfiguration : '5l_uv_v_b_yg_r'
  const legacySlots = normalizeSlots(value.slots, dedupeSlots)
  const legacyWizard = normalizeWizardState(value.wizard, {
    cytometer,
    configuration,
    measurement_mode: responseMeasurementModeForCytometer(cytometer),
  })
  const legacyPanel: CytometerPanelState = {
    configuration,
    slots: legacySlots,
    markers: normalizeMarkers(value.markers),
    wizard: alignWizardFluorophores(legacyWizard, legacySlots),
  }
  const rawCytometerPanels = isRecord(value.cytometerPanels) ? value.cytometerPanels : {}
  const cytometerPanels = Object.fromEntries(
    Object.entries(rawCytometerPanels)
      .map(([key, panel]) => [
        key,
        normalizeCytometerPanel(panel, key === cytometer ? configuration : '', key, dedupeSlots),
      ] as const)
      .filter((entry): entry is [string, CytometerPanelState] => entry[1] !== null),
  )
  cytometerPanels[cytometer] = legacyPanel
  const activePanel = cytometerPanels[cytometer]
  const savedSidebarWidth = Number(scalar(value.sidebarWidth))
  const savedPlotScale = Number(scalar(value.plotScale))
  const legacyPlotHeight = Number(scalar(value.plotHeight))
  const normalizedPlotScale = Number.isFinite(savedPlotScale)
    ? savedPlotScale
    : Number.isFinite(legacyPlotHeight)
      ? (legacyPlotHeight / 230) * 100
      : DEFAULT_PLOT_SCALE
  const rawProvenance = value.provenance
  let provenance: OpenSuiteProvenance | undefined
  if (rawProvenance !== undefined) {
    try {
      if (verifyProvenance) {
        const inspection = inspectOpenPanelProjectProvenance(value)
        if (inspection.status === 'mismatch') throw new ProjectValidationError('This project file has a mismatching provenance checksum.')
        if (inspection.status === 'verified') provenance = inspection.provenance
      } else {
        provenance = inspectOpenSuiteProvenance(rawProvenance)
      }
    } catch (error) {
      if (error instanceof ProvenanceValidationError) throw new ProjectValidationError(error.message)
      throw error
    }
  }
  return {
    cytometer,
    configuration: activePanel.configuration || configuration,
    slots: activePanel.slots,
    markers: activePanel.markers,
    tab,
    theme,
    sidebarWidth: Number.isFinite(savedSidebarWidth)
      ? Math.min(440, Math.max(180, savedSidebarWidth))
      : 214,
    sidebarCollapsed: scalar(value.sidebarCollapsed) === true,
    plotScale: scalar(value.plotScaleMode) === 'fit-width'
      ? Math.min(MAX_PLOT_SCALE, Math.max(MIN_PLOT_SCALE, Math.round(normalizedPlotScale)))
      : DEFAULT_PLOT_SCALE,
    plotScaleMode: 'fit-width',
    wizard: activePanel.wizard,
    ...(value.viaOpenGate === true ? { viaOpenGate: true } : {}),
    cytometerPanels,
    ...(provenance ? { provenance } : {}),
  }
}

function parseProjectText(text: string, rejectDuplicateSlots: boolean): ProjectState {
  assertProjectTextWithinLimit(text)
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('This project file is not valid JSON.')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('This project file does not contain an OpenPanel project.')
  }
  const record = value as Record<string, unknown>
  if (record.kind !== undefined && record.kind !== PROJECT_FILE_KIND) {
    throw new Error('This JSON file belongs to a different application.')
  }
  if (record.version !== undefined && record.version !== PROJECT_FILE_VERSION) {
    throw new Error(`OpenPanel project version ${String(record.version)} is not supported.`)
  }
  const legacyConfig = record.config && typeof record.config === 'object' && !Array.isArray(record.config)
    ? record.config as Record<string, unknown>
    : record
  try {
    assertProjectResourceLimits(value, false)
    if (legacyConfig !== value) assertProjectResourceLimits(legacyConfig, false)
    if (rejectDuplicateSlots) assertNoDuplicateSlots(legacyConfig)
    const normalized = normalizeState(legacyConfig, false)
    assertProjectResourceLimits(normalized, false)
    assertProjectTextWithinLimit(serializeNormalizedProject(normalized))
    return normalized
  } catch (error) {
    if (error instanceof ProjectResourceLimitError || error instanceof ProjectValidationError) attachRawProjectValue(error, legacyConfig)
    throw error
  }
}

export function parseProject(text: string): ProjectState {
  return parseProjectText(text, true)
}

export async function loadActiveProject(): Promise<ProjectState | null> {
  try {
    const db = await database()
    const stored = await db.get(PROJECT_STORE, ACTIVE_PROJECT_KEY) as ProjectState | undefined
    if (stored) {
      try {
        assertNoDuplicateSlots(stored as unknown as Record<string, unknown>)
        const normalized = normalizeState(stored as unknown as Record<string, unknown>)
        assertProjectTextWithinLimit(serializeNormalizedProject(normalized))
        return normalized
      } catch (error) {
        if ((error instanceof ProjectResourceLimitError || error instanceof ProjectValidationError) && isRecord(stored)) attachRawProjectValue(error, stored)
        throw error
      }
    }
  } catch (error) {
    if (error instanceof ProjectResourceLimitError || error instanceof ProjectValidationError) throw error
    // IndexedDB can be unavailable in hardened/private contexts; migrate from localStorage below.
  }
  try {
    const legacy = readLocalStorage(LEGACY_STORAGE_KEY)
    return legacy ? parseProjectText(legacy, true) : null
  } catch (error) {
    if (error instanceof ProjectResourceLimitError || error instanceof ProjectValidationError) throw error
    return null
  }
}

export async function saveActiveProject(state: ProjectState): Promise<void> {
  assertNoDuplicateSlots(state as unknown as Record<string, unknown>)
  const normalizedState = normalizeState(state as unknown as Record<string, unknown>, true, true, true, false)
  const serializedState = serializeProject(normalizedState)
  const persistedState = projectStateFromSerialized(serializedState)
  try {
    await (await database()).put(PROJECT_STORE, persistedState, ACTIVE_PROJECT_KEY)
  } catch {
    if (!writeLocalStorage(LEGACY_STORAGE_KEY, serializedState)) {
      throw new Error('OpenPanel active project could not be persisted in local storage.')
    }
  }
}

function normalizePanelName(name: string): string {
  return name.trim().replace(/\s+/g, ' ') || 'Untitled panel'
}

function safeStoredProjectState(value: Record<string, unknown>): ProjectState {
  const safeString = (candidate: unknown, fallback: string): string => (
    typeof candidate === 'string' && candidate.length <= PROJECT_RESOURCE_LIMITS.maxStringLength
      ? candidate
      : fallback
  )
  return {
    cytometer: safeString(scalar(value.cytometer), 'aurora'),
    configuration: safeString(scalar(value.configuration), '5l_uv_v_b_yg_r'),
    slots: Array(18).fill(''),
    markers: {},
    tab: 'panel',
    theme: 'light',
    sidebarWidth: 214,
    sidebarCollapsed: false,
    plotScale: DEFAULT_PLOT_SCALE,
    plotScaleMode: 'fit-width',
    wizard: null,
    cytometerPanels: {},
  }
}

type RecoveredProjectState = {
  state: ProjectState
  discarded: string[]
}

function recoveryDiscardSummary(label: string, items: string[]): string | undefined {
  if (items.length === 0) return undefined
  const preview = items.slice(0, 5).map((item) => JSON.stringify(item)).join(', ')
  const suffix = items.length > 5 ? ', ...' : ''
  return `${label} ${items.length} item(s) [${preview}${suffix}]`
}

function recoveryClearedValues(
  value: Record<string, unknown>,
  label: string,
  path: string,
  discarded: string[],
): void {
  const summary = recoveryDiscardSummary(
    label,
    Object.entries(value)
      .filter(([, item]) => typeof item !== 'string' || item.length > PROJECT_RESOURCE_LIMITS.maxStringLength)
      .map(([key]) => `${path}.${key}`),
  )
  if (summary) discarded.push(summary)
}

function recoveryDiscardedItems(value: Record<string, unknown>, safeCytometer: string): string[] {
  const discarded: string[] = []
  const recordWizardDrops = (candidate: unknown, label: string): void => {
    if (!isRecord(candidate)) return
    if (!Array.isArray(candidate.markers) || candidate.markers.length === 0) {
      discarded.push(`${label} discarded`)
    } else if (candidate.markers.length > PROJECT_RESOURCE_LIMITS.maxWizardMarkers) {
      const summary = recoveryDiscardSummary(
        `${label} marker entries`,
        Array.from(
          { length: candidate.markers.length - PROJECT_RESOURCE_LIMITS.maxWizardMarkers },
          (_, index) => String(index + PROJECT_RESOURCE_LIMITS.maxWizardMarkers),
        ),
      )
      if (summary) discarded.push(summary)
    }
    if (isRecord(candidate.coexpression) && Object.keys(candidate.coexpression).length > PROJECT_RESOURCE_LIMITS.maxCoexpressionEntries) {
      const summary = recoveryDiscardSummary(
        `${label} coexpression entries`,
        Object.keys(candidate.coexpression).slice(PROJECT_RESOURCE_LIMITS.maxCoexpressionEntries),
      )
      if (summary) discarded.push(summary)
    }
    if (isRecord(candidate.results)) discarded.push(`${label} results`)
  }
  recordWizardDrops(value.wizard, 'wizard')
  if (Array.isArray(value.slots)) {
    const cleared = value.slots
      .map((slot, index) => (typeof slot !== 'string' || slot.length > PROJECT_RESOURCE_LIMITS.maxStringLength ? String(index) : null))
      .filter((entry): entry is string => entry !== null)
    const clearedSummary = recoveryDiscardSummary('slot values cleared at indices', cleared)
    if (clearedSummary) discarded.push(clearedSummary)
    if (value.slots.length > PROJECT_RESOURCE_LIMITS.maxSlots) {
      const summary = recoveryDiscardSummary(
        'slots at indices',
        Array.from({ length: value.slots.length - PROJECT_RESOURCE_LIMITS.maxSlots }, (_, index) => String(index + PROJECT_RESOURCE_LIMITS.maxSlots)),
      )
      if (summary) discarded.push(summary)
    }
  }
  if (isRecord(value.markers)) {
    recoveryClearedValues(value.markers, 'marker values cleared', 'project.markers', discarded)
    const validKeys = Object.keys(value.markers)
      .filter((key) => /^(0|[1-9]\d*)$/.test(key) && Number.isSafeInteger(Number(key)))
    if (validKeys.length > PROJECT_RESOURCE_LIMITS.maxMarkers) {
      discarded.push(recoveryDiscardSummary('marker slots', validKeys.slice(PROJECT_RESOURCE_LIMITS.maxMarkers)) as string)
    }
  }
  if (isRecord(value.cytometerPanels)) {
    const panelKeys = Object.keys(value.cytometerPanels).filter((key) => key !== safeCytometer)
    const retainedPanelLimit = PROJECT_RESOURCE_LIMITS.maxCytometerPanels - 1
    if (panelKeys.length > retainedPanelLimit) {
      const summary = recoveryDiscardSummary('cytometer panels', panelKeys.slice(retainedPanelLimit))
      if (summary) discarded.push(summary)
    }
    Object.entries(value.cytometerPanels).forEach(([panelKey, panel]) => {
      if (!isRecord(panel)) return
      if (Array.isArray(panel.slots)) {
        const cleared = panel.slots
          .map((slot, index) => (typeof slot !== 'string' || slot.length > PROJECT_RESOURCE_LIMITS.maxStringLength ? `${panelKey}.slots[${index}]` : null))
          .filter((entry): entry is string => entry !== null)
        const summary = recoveryDiscardSummary('slot values cleared', cleared)
        if (summary) discarded.push(summary)
      }
      if (isRecord(panel.markers)) recoveryClearedValues(panel.markers, 'marker values cleared', `${panelKey}.markers`, discarded)
      recordWizardDrops(panel.wizard, `wizard state for '${panelKey}'`)
    })
  }
  return discarded
}

function recoveryLoadError(message: string, discarded: string[]): string {
  return discarded.length > 0
    ? `${message} Recovery retained a bounded view and discarded ${discarded.join('; ')}.`
    : message
}

function recoverStoredProjectState(value: Record<string, unknown>): RecoveredProjectState {
  const safeString = (candidate: unknown, fallback: string): string => (
    typeof candidate === 'string' && candidate.length <= PROJECT_RESOURCE_LIMITS.maxStringLength
      ? candidate
      : fallback
  )
  const safeSlots = (candidate: unknown): string[] => (
    Array.isArray(candidate)
      ? candidate.slice(0, PROJECT_RESOURCE_LIMITS.maxSlots).map((slot) => typeof slot === 'string' && slot.length <= PROJECT_RESOURCE_LIMITS.maxStringLength ? slot : '')
      : Array(18).fill('')
  )
  const safeMarkers = (candidate: unknown): Record<string, string> => {
    if (!isRecord(candidate)) return {}
    return Object.fromEntries(
      Object.entries(candidate)
        .filter(([key]) => /^(0|[1-9]\d*)$/.test(key) && Number.isSafeInteger(Number(key)))
        .slice(0, PROJECT_RESOURCE_LIMITS.maxMarkers)
      .map(([key, marker]) => [
          key,
          typeof marker === 'string' && marker.length <= PROJECT_RESOURCE_LIMITS.maxStringLength ? marker : '',
        ]),
    )
  }
  const safeWizard = (candidate: unknown): Record<string, unknown> | null => {
    if (!isRecord(candidate) || !Array.isArray(candidate.markers)) return null
    const markers = candidate.markers
      .slice(0, PROJECT_RESOURCE_LIMITS.maxWizardMarkers)
      .filter(isRecord)
      .map((marker, index) => ({
        id: safeString(scalar(marker.id), `marker-${index}`),
        slotIndex: Number.isFinite(Number(scalar(marker.slotIndex))) ? Number(scalar(marker.slotIndex)) : index,
        name: safeString(scalar(marker.name), ''),
        antigenDensity: isAntigenDensity(marker.antigenDensity)
          ? marker.antigenDensity
          : isAntigenDensity(marker.frequency) ? marker.frequency : 'medium',
        currentFluorophore: safeString(scalar(marker.currentFluorophore), ''),
      }))
    if (markers.length === 0) return null
    const coexpression = isRecord(candidate.coexpression)
      ? Object.fromEntries(Object.entries(candidate.coexpression).slice(0, PROJECT_RESOURCE_LIMITS.maxCoexpressionEntries))
      : {}
    return {
      desiredSize: candidate.desiredSize,
      markers,
      coexpression,
      coexpressionScale: candidate.coexpressionScale === 5 ? 5 : undefined,
      coexpressionVisited: candidate.coexpressionVisited === true,
      coexpressionCompleted: candidate.coexpressionCompleted === true,
      inputsChanged: candidate.inputsChanged === true,
      activeTab: candidate.activeTab,
      results: null,
      resultsInvalidated: isRecord(candidate.results),
      resultMode: candidate.resultMode,
      resultSort: candidate.resultSort,
    }
  }
  const safeCytometer = safeString(value.cytometer, 'aurora')
  const safeCytometerPanels: Record<string, Record<string, unknown>> = {}
  if (isRecord(value.cytometerPanels)) {
    Object.entries(value.cytometerPanels)
      .filter(([key]) => key !== safeCytometer)
      .slice(0, PROJECT_RESOURCE_LIMITS.maxCytometerPanels - 1)
      .forEach(([key, panel]) => {
      if (!isRecord(panel)) return
      safeCytometerPanels[key] = {
        configuration: safeString(panel.configuration, ''),
        slots: safeSlots(panel.slots),
        markers: safeMarkers(panel.markers),
        wizard: safeWizard(panel.wizard),
      }
      })
  }
  return {
    state: normalizeState({
      cytometer: safeCytometer,
      configuration: safeString(value.configuration, '5l_uv_v_b_yg_r'),
      slots: safeSlots(value.slots),
      markers: safeMarkers(value.markers),
      tab: safeString(value.tab, 'panel'),
      theme: safeString(value.theme, 'light'),
      sidebarWidth: 214,
      sidebarCollapsed: false,
      plotScale: DEFAULT_PLOT_SCALE,
      plotScaleMode: 'fit-width',
      wizard: safeWizard(value.wizard),
      cytometerPanels: safeCytometerPanels,
    }, true, false, false),
    discarded: recoveryDiscardedItems(value, safeCytometer),
  }
}

function normalizeStoredPanel(value: unknown): StoredPanelProject | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || typeof record.name !== 'string') return null
  if (!record.state || typeof record.state !== 'object' || Array.isArray(record.state)) return null
  const createdAt = typeof record.createdAt === 'string' ? record.createdAt : new Date(0).toISOString()
  const updatedAt = typeof record.updatedAt === 'string' ? record.updatedAt : createdAt
  let state: ProjectState
  let loadError: string | undefined
  try {
    assertNoDuplicateSlots(record.state as Record<string, unknown>)
    state = normalizeState(record.state as Record<string, unknown>)
    assertProjectTextWithinLimit(serializeNormalizedProject(state))
  } catch (error) {
    try {
      const recovered = recoverStoredProjectState(record.state as Record<string, unknown>)
      state = recovered.state
      loadError = recoveryLoadError(error instanceof Error ? error.message : 'Saved panel state could not be restored.', recovered.discarded)
    } catch {
      state = safeStoredProjectState(record.state as Record<string, unknown>)
    }
    if (!loadError) loadError = error instanceof Error ? error.message : 'Saved panel state could not be restored.'
  }
  const panel: StoredPanelProject = {
    id: record.id,
    name: normalizePanelName(record.name),
    createdAt,
    updatedAt,
    archivedAt: typeof record.archivedAt === 'string' ? record.archivedAt : undefined,
    state,
    ...(loadError ? { loadError } : {}),
  }
  return panel
}

function readFallbackRecords(): Record<string, unknown>[] {
  try {
    const parsed = JSON.parse(readLocalStorage(PANEL_LIBRARY_STORAGE_KEY) || '[]')
    return Array.isArray(parsed)
      ? parsed.filter(isRecord)
      : []
  } catch {
    return []
  }
}

function fallbackLibrary(): StoredPanelProject[] {
  return readFallbackRecords()
    .map(normalizeStoredPanel)
    .filter((panel): panel is StoredPanelProject => panel !== null)
}

function writeFallbackLibrary(panels: StoredPanelProject[]): void {
  const persistedById = new Map(
    readFallbackRecords()
      .filter((record): record is Record<string, unknown> & { id: string } => typeof record.id === 'string')
      .map((record) => [record.id, record] as const),
  )
  const serialized = JSON.stringify(panels.map((panel) => (
    (panel.loadError ? persistedById.get(panel.id) : undefined)
    ?? panel
  )))
  if (!writeLocalStorage(PANEL_LIBRARY_STORAGE_KEY, serialized)) {
    throw new Error('OpenPanel panel library could not be persisted in local storage.')
  }
}

function createPanelId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `panel-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export async function listPanelProjects(): Promise<StoredPanelProject[]> {
  try {
    const db = await database()
    const keys = await db.getAllKeys(PROJECT_STORE)
    const values = await db.getAll(PROJECT_STORE)
    return values
      .map((value, index) => String(keys[index]).startsWith(PANEL_KEY_PREFIX)
        ? normalizeStoredPanel(value)
        : null)
      .filter((panel): panel is StoredPanelProject => panel !== null)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  } catch {
    return fallbackLibrary().sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  }
}

export async function loadPanelProject(id: string): Promise<StoredPanelProject | null> {
  try {
    const stored = await (await database()).get(PROJECT_STORE, `${PANEL_KEY_PREFIX}${id}`)
    return normalizeStoredPanel(stored)
  } catch {
    return fallbackLibrary().find((panel) => panel.id === id) ?? null
  }
}

export function setActivePanelProject(id: string): void {
  writeLocalStorage(ACTIVE_PANEL_ID_STORAGE_KEY, id)
}

async function storeActivePanel(panel: StoredPanelProject, serializedState: string) {
  const db = await database().catch(() => null)
  if (!db) {
    // The fallback library is authoritative. A full disk must not turn a successful
    // library write into an apparent failure just because the legacy copy won't fit.
    writeFallbackLibrary([panel, ...fallbackLibrary().filter(candidate => candidate.id !== panel.id)])
    writeLocalStorage(LEGACY_STORAGE_KEY, serializedState)
    return
  }
  // Both records must commit together. Never redirect a failed transaction to
  // localStorage where the next IndexedDB read would silently hide the new edit.
  const transaction = db.transaction(PROJECT_STORE, 'readwrite')
  await Promise.all([
    transaction.done,
    transaction.store.put(panel, PANEL_KEY_PREFIX + panel.id),
    transaction.store.put(panel.state, ACTIVE_PROJECT_KEY),
  ])
}

export async function createPanelProject(
  name: string,
  state: ProjectState,
): Promise<StoredPanelProject> {
  assertNoDuplicateSlots(state as unknown as Record<string, unknown>)
  const now = new Date().toISOString()
  const normalizedState = normalizeState(state as unknown as Record<string, unknown>, true, true, true, false)
  const serializedState = serializeProject(normalizedState)
  const panel: StoredPanelProject = {
    id: createPanelId(),
    name: normalizePanelName(name),
    createdAt: now,
    updatedAt: now,
    state: projectStateFromSerialized(serializedState),
  }
  await storeActivePanel(panel, serializedState)
  setActivePanelProject(panel.id)
  return panel
}

export async function savePanelProject(
  id: string,
  name: string,
  state: ProjectState,
): Promise<StoredPanelProject> {
  const existing = await loadPanelProject(id)
  if (existing?.loadError) return existing
  assertNoDuplicateSlots(state as unknown as Record<string, unknown>)
  const now = new Date().toISOString()
  const normalizedState = normalizeState(state as unknown as Record<string, unknown>, true, true, true, false)
  const serializedState = serializeProject(normalizedState)
  const panel: StoredPanelProject = {
    id,
    name: normalizePanelName(name),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    archivedAt: existing?.archivedAt,
    state: projectStateFromSerialized(serializedState),
  }
  await storeActivePanel(panel, serializedState)
  setActivePanelProject(id)
  return panel
}

export async function loadLastPanelProject(): Promise<StoredPanelProject | null> {
  const activeId = readLocalStorage(ACTIVE_PANEL_ID_STORAGE_KEY)
  if (activeId) {
    const active = await loadPanelProject(activeId)
    if (active && !active.archivedAt) return active
    removeLocalStorage(ACTIVE_PANEL_ID_STORAGE_KEY)
  }

  const panels = await listPanelProjects()
  const latestActivePanel = panels.find((panel) => !panel.archivedAt)
  if (latestActivePanel) {
    setActivePanelProject(latestActivePanel.id)
    return latestActivePanel
  }

  // A populated library is authoritative, even when every project is archived.
  // Legacy single-state recovery must never resurrect an explicitly archived panel.
  if (panels.length > 0) return null

  let legacy: ProjectState | null
  try {
    legacy = await loadActiveProject()
  } catch (error) {
    if (!(error instanceof ProjectResourceLimitError || error instanceof ProjectValidationError)) return null
    const recovered = error.rawValue
      ? recoverStoredProjectState(error.rawValue)
      : { state: safeStoredProjectState({}), discarded: [] }
    return {
      id: ACTIVE_PROJECT_KEY,
      name: 'Recovered panel',
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      state: recovered.state,
      loadError: recoveryLoadError(error.message, recovered.discarded),
    }
  }
  if (!legacy || !legacy.slots.some(Boolean)) return null
  return createPanelProject('Recovered panel', legacy)
}

async function writeStoredPanel(panel: StoredPanelProject): Promise<StoredPanelProject> {
  try {
    await (await database()).put(PROJECT_STORE, panel, `${PANEL_KEY_PREFIX}${panel.id}`)
  } catch {
    writeFallbackLibrary([panel, ...fallbackLibrary().filter((candidate) => candidate.id !== panel.id)])
  }
  return panel
}

export async function renamePanelProject(
  id: string,
  name: string,
): Promise<StoredPanelProject | null> {
  const panel = await loadPanelProject(id)
  if (!panel) return null
  if (panel.loadError) return panel
  return writeStoredPanel({
    ...panel,
    name: normalizePanelName(name),
    updatedAt: new Date().toISOString(),
  })
}

export async function duplicatePanelProject(
  id: string,
): Promise<StoredPanelProject | null> {
  const panel = await loadPanelProject(id)
  if (!panel) return null
  if (panel.loadError) return null
  const now = new Date().toISOString()
  const duplicate: StoredPanelProject = {
    ...panel,
    id: createPanelId(),
    name: normalizePanelName(`${panel.name} copy`),
    createdAt: now,
    updatedAt: now,
    archivedAt: undefined,
    state: normalizeState(panel.state as unknown as Record<string, unknown>),
  }
  return writeStoredPanel(duplicate)
}

export async function archivePanelProject(
  id: string,
): Promise<StoredPanelProject | null> {
  const panel = await loadPanelProject(id)
  if (!panel) return null
  if (panel.loadError) return panel
  const archived = await writeStoredPanel({
    ...panel,
    archivedAt: new Date().toISOString(),
  })
  if (readLocalStorage(ACTIVE_PANEL_ID_STORAGE_KEY) === id) {
    removeLocalStorage(ACTIVE_PANEL_ID_STORAGE_KEY)
  }
  return archived
}

export async function restorePanelProject(
  id: string,
): Promise<StoredPanelProject | null> {
  const panel = await loadPanelProject(id)
  if (!panel) return null
  if (panel.loadError) return panel
  const restored = { ...panel }
  delete restored.archivedAt
  return writeStoredPanel({
    ...restored,
    updatedAt: new Date().toISOString(),
  })
}

export async function deletePanelProject(id: string): Promise<void> {
  if (id === ACTIVE_PROJECT_KEY) {
    try {
      await (await database()).delete(PROJECT_STORE, ACTIVE_PROJECT_KEY)
    } catch {
      // Continue below so deletion clears both storage backends.
    }
    removeLocalStorage(LEGACY_STORAGE_KEY)
    removeLocalStorage(ACTIVE_PANEL_ID_STORAGE_KEY)
    return
  }
  try {
    await (await database()).delete(PROJECT_STORE, `${PANEL_KEY_PREFIX}${id}`)
  } catch {
    writeFallbackLibrary(fallbackLibrary().filter((panel) => panel.id !== id))
  }
  if (readLocalStorage(ACTIVE_PANEL_ID_STORAGE_KEY) === id) {
    removeLocalStorage(ACTIVE_PANEL_ID_STORAGE_KEY)
  }
}
