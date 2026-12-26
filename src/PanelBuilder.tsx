/* eslint-disable react-refresh/only-export-components -- pure panel helpers remain colocated with their component contract */
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { ArrowLeft, ChevronDown, Download, FileJson2, FileSpreadsheet, Minus, PanelLeftClose, PanelLeftOpen, Plus, Redo2, Trash2, Undo2, Upload, WandSparkles, X } from 'lucide-react';
import './PanelBuilder.css';
import { ClearPanelConfirmation } from './ClearPanelConfirmation';
import { ModuleLoadingState } from './ModuleLoadingState';
import type { WizardApplication } from './PanelWizard';
import { PanelVisualizations } from './PanelVisualizations';
import { rankUiSelectOptions } from './uiSelectSearch';
import { checkPanel, exportSuitePanel, readSuitePanel } from './openSuitePanel';
import { projectJsonFilename } from './browserFiles';
import { buildPanelPayload, resolveKnownConfiguration } from './spectralEngine';
import { fluorophoreIdentity } from './fluorophoreNames';
import { CYTOMETER_ALIASES } from './cytometerAliases';
import {
    parseProject,
    DEFAULT_PLOT_SCALE,
    MAX_PLOT_SCALE,
    MIN_PLOT_SCALE,
    PROJECT_RESOURCE_LIMITS,
    alignWizardFluorophores,
    serializeProject,
} from './projectStore';
import type { CytometerPanelState, ProjectState } from './projectStore';
import {
    openPanelHostOwns,
    useOpenPanelApplicationContext,
    useOpenPanelHostServices,
    useOpenPanelLifecycle,
} from './module/hostServices';
import type { OpenPanelAssetResolver } from './module/hostServices';
import type { OpenSuiteProvenance } from './provenance';
import { ThemeSelector } from './ThemeSelector';
import { useOpenPanelTheme } from './OpenPanelTheme';
import type { WizardProjectState } from './panelWizardEngine';
import {
    PdfIcon,
    assertPanelMarkersWithinCapacity,
    assertPanelSlotsWithinCapacity,
    binEmission,
    buildFluorLookup,
    csvEscape,
    detectImportedPanelRows,
    emptySlots,
    getCytometerName,
    laserOrder,
    mapDetectorToEmission,
    matchImportedFluor,
    unique,
    validatePanelFluorophores,
} from './panelBuilderShared';
import { createRefreshSequence } from './refreshSequence';
import type {
    FluorInfo,
    NumericRow,
    PanelPayload,
    TabId,
} from './panelBuilderShared';

type PanelBuilderProps = {
    mode?: 'standalone' | 'embedded';
    hostTheme?: 'light' | 'dark' | null;
    embedded?: boolean;
    cockpitTheme?: 'light' | 'dark' | null;
    projectPath?: string;
    projectRevision?: string;
    initialCytometer?: string;
    initialConfiguration?: string;
    initialProject?: ProjectState;
    projectId?: string;
    projectName?: string;
    initialError?: string;
    recoveryMode?: boolean;
    onRequestExit?: () => void | Promise<void>;
};

const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 440;
const SIDEBAR_KEYBOARD_STEP = 12;
const MAX_PANEL_HISTORY = 100;

const panelCapacityMessage = (colorCount: number, detectorCount: number) => (
    `This panel has ${colorCount} colors, but the selected configuration has only ${detectorCount} detectors. Remove colors before calculating or adding to the panel.`
);

export function shouldSkipSlotUpdate(currentSlots: string[], index: number, fluor: string): boolean {
    const requestedIdentity = fluorophoreIdentity(fluor);
    return Boolean(fluor && currentSlots.some((existing, slotIndex) => (
        slotIndex !== index && fluorophoreIdentity(existing) === requestedIdentity
    )))
        || fluorophoreIdentity(currentSlots[index]) === requestedIdentity;
}

export function panelErrorMessage(error: unknown, fallback: string): string {
    return error instanceof Error ? error.message : fallback;
}

export function filterPanelOptions(
    payload: PanelPayload | null,
    query: string,
    selected: ReadonlySet<string>,
    currentSlot: string,
): FluorInfo[] {
    if (!payload) return [];
    const selectedIdentities = new Set(Array.from(selected, fluorophoreIdentity));
    const currentIdentity = fluorophoreIdentity(currentSlot);
    const baseOptions = payload.fluorophores
        .filter((fluorophore) => {
            const identity = fluorophoreIdentity(fluorophore.fluorophore);
            return !selectedIdentities.has(identity) || currentIdentity === identity;
        });
    return rankUiSelectOptions(
        baseOptions.map((option) => ({ value: option.fluorophore, label: option.fluorophore, option })),
        query,
    ).map(({ option }) => option).slice(0, 80);
}

export function assertPanelPayload(payload: PanelPayload | null): PanelPayload {
    if (!payload) throw new Error('Panel data is not ready.');
    return payload;
}

export function popHistorySnapshot<T>(historyBusy: boolean, snapshots: T[]): T | null {
    if (historyBusy) return null;
    return snapshots.pop() ?? null;
}

export async function runHistoryAction<T>(
    historyBusy: boolean,
    snapshots: T[],
    action: (snapshot: T) => void | Promise<void>,
): Promise<void> {
    const snapshot = popHistorySnapshot(historyBusy, snapshots);
    if (!snapshot) return;
    await action(snapshot);
}

export function canBeginSidebarResize(sidebarCollapsed: boolean, sidebar: HTMLElement | null): boolean {
    return !sidebarCollapsed && Boolean(sidebar);
}

export function withSidebarResizeTarget(
    sidebarCollapsed: boolean,
    sidebar: HTMLElement | null,
    onReady: (sidebar: HTMLElement) => void,
): void {
    if (!canBeginSidebarResize(sidebarCollapsed, sidebar) || !sidebar) return;
    onReady(sidebar);
}

export function appendPanelSlot(
    payload: PanelPayload | null,
    currentSlots: string[],
    onCapacityError: (message: string) => void,
    onAppend: (nextSlots: string[]) => void,
): void {
    if (payload && currentSlots.length >= payload.max_panel_size) {
        onCapacityError(`The selected configuration supports a maximum of ${payload.max_panel_size} colors because it has ${payload.max_panel_size} detectors.`);
        return;
    }
    onAppend([...currentSlots, '']);
}

export function trimInitialPanel(
    slots: string[],
    markers: Record<number, string>,
    maxPanelSize: number,
): { slots: string[]; markers: Record<number, string> } | null {
    const colorCount = new Set(slots.filter(Boolean).map(fluorophoreIdentity)).size;
    if (colorCount > maxPanelSize || slots.length <= maxPanelSize) return null;
    // Older imports may have placed assignments beyond the instrument capacity.
    // Preserve occupied slots and their wizard indices until explicitly removed.
    if (slots.slice(maxPanelSize).some(Boolean)
        || Object.entries(markers).some(([index, marker]) => Number(index) >= maxPanelSize && marker)) return null;
    const nextSlots = slots.slice(0, maxPanelSize);
    const nextMarkers = Object.fromEntries(
        Object.entries(markers)
            .map(([key, value]) => [Number(key), value] as const)
            .filter(([slotIndex]) => slotIndex < maxPanelSize),
    );
    return { slots: nextSlots, markers: nextMarkers };
}

export function resolvePanelBuilderTheme(
    embedded: boolean,
    cockpitTheme: 'light' | 'dark' | null,
    theme: 'light' | 'dark',
): 'light' | 'dark' {
    return embedded && cockpitTheme ? cockpitTheme : theme;
}

export function createPanelBuilderProjectState(
    cytometer: string,
    configuration: string,
    theme: 'light' | 'dark',
    slots: string[],
    markers: Record<number, string>,
    tab: TabId,
    sidebarWidth: number,
    sidebarCollapsed: boolean,
    plotScale: number,
    wizard: WizardProjectState | null,
    cytometerPanels: Record<string, CytometerPanelState>,
    provenance?: OpenSuiteProvenance,
    viaOpenGate = false,
): ProjectState {
    const activeCytometer = getCytometerName(cytometer);
    const activePanel: CytometerPanelState = {
        configuration: getCytometerName(configuration),
        slots,
        markers,
        wizard,
    };
    const panelEntries = Object.entries(cytometerPanels);
    const sourceKeysByCanonical = new Map<string, string[]>();
    panelEntries.forEach(([panelCytometer]) => {
        const canonical = CYTOMETER_ALIASES[panelCytometer.toLowerCase().replace(/[^a-z0-9]+/g, '')] ?? panelCytometer;
        const sources = sourceKeysByCanonical.get(canonical) ?? [];
        sources.push(panelCytometer);
        sourceKeysByCanonical.set(canonical, sources);
    });
    const canonicalPanels: Record<string, CytometerPanelState> = {};
    panelEntries.forEach(([panelCytometer, panel]) => {
        const canonical = CYTOMETER_ALIASES[panelCytometer.toLowerCase().replace(/[^a-z0-9]+/g, '')] ?? panelCytometer;
        // Imports reject these collisions before editor state is installed. If
        // an older stored state still contains one, preserve both raw keys
        // rather than silently overwriting one panel during autosave.
        const key = (sourceKeysByCanonical.get(canonical)?.length ?? 0) > 1
            ? panelCytometer
            : canonical;
        canonicalPanels[key] = panel;
    });
    return {
        cytometer: activeCytometer,
        configuration: activePanel.configuration,
        theme,
        slots,
        markers,
        tab,
        sidebarWidth,
        sidebarCollapsed,
        plotScale,
        plotScaleMode: 'fit-width',
        wizard,
        cytometerPanels: {
            ...canonicalPanels,
            [activeCytometer]: activePanel,
        },
        ...(provenance ? { provenance } : {}),
        ...(viaOpenGate ? { viaOpenGate } : {}),
    };
}

export function synchronizeWizardPanelState(
    current: WizardProjectState | null,
    nextSlots: string[],
    removedSlotIndex?: number,
    invalidateResults = true,
): WizardProjectState | null {
    if (!current) return null;
    let changed = false;
    const remainingMarkers = current.markers
        .filter((marker) => marker.slotIndex !== removedSlotIndex);
    if (remainingMarkers.length !== current.markers.length) changed = true;
    const nextMarkers = remainingMarkers
        .map((marker) => {
            const slotIndex = removedSlotIndex !== undefined && marker.slotIndex > removedSlotIndex
                ? marker.slotIndex - 1
                : marker.slotIndex;
            const currentFluorophore = nextSlots[slotIndex] ?? '';
            if (slotIndex === marker.slotIndex && currentFluorophore === marker.currentFluorophore) {
                return marker;
            }
            changed = true;
            return { ...marker, slotIndex, currentFluorophore };
        });
    const desiredSize = removedSlotIndex === undefined
        ? current.desiredSize
        : Math.min(current.desiredSize, nextSlots.length);
    if (desiredSize !== current.desiredSize) changed = true;
    if (!changed) return null;
    return {
        ...current,
        desiredSize,
        markers: nextMarkers,
        results: invalidateResults && current.results ? null : current.results,
    };
}

export function panelFilterValues(
    queries: Record<number, string>,
    slots: string[],
    slotIndex: number,
): { query: string; currentSlot: string } {
    return {
        query: queries[slotIndex] ?? '',
        currentSlot: slots[slotIndex] ?? '',
    };
}

export function ensureBootPromise<T>(
    existing: Promise<T> | null,
    create: () => Promise<T>,
): Promise<T> {
    return existing ?? create();
}

export function panelOutsideClickActions(
    target: HTMLElement | null,
    fileActionsContains: boolean,
): { clearActiveSlot: boolean; clearFileMenu: boolean } {
    if (!target || typeof target.closest !== 'function') {
        return { clearActiveSlot: false, clearFileMenu: false };
    }
    return {
        clearActiveSlot: !target.closest('.selector-row') && !target.closest('.clear-slot'),
        clearFileMenu: !fileActionsContains,
    };
}

export function shouldDismissClearConfirmation(clearingPanel: boolean): boolean {
    return !clearingPanel;
}

export function hasSelectedFile(file: File | null): file is File {
    return Boolean(file);
}

export function resetFileInputValue(input: HTMLInputElement | null): void {
    if (input) input.value = '';
}

export function bootErrorLabel(error: string): string {
    return error || 'The bundled spectral data could not be opened.';
}

export function selectorDisplayValue(
    activeSlot: number | null,
    index: number,
    queries: Record<number, string>,
    fluor: string,
): string {
    return activeSlot === index ? (queries[index] ?? fluor) : fluor;
}

export function reindexRemovedSlot(slotIndex: number, removedIndex: number): number {
    return slotIndex > removedIndex ? slotIndex - 1 : slotIndex;
}

const loadPanelWizard = () => import('./PanelWizard');
const PanelWizard = lazy(() => loadPanelWizard().then((module) => ({ default: module.PanelWizard })));

type PanelEditSnapshot = {
    viaOpenGate: boolean;
    slots: string[];
    markers: Record<number, string>;
    wizard: WizardProjectState | null;
};

function canonicalizeSlotsForPayload(slots: string[], payload: PanelPayload): string[] {
    const lookup = buildFluorLookup(payload.fluorophores);
    const canonicalSlots = slots.map((slot) => {
        const trimmed = slot.trim();
        return trimmed ? (matchImportedFluor(trimmed, lookup) || trimmed) : '';
    });
    const firstIndexByIdentity = new Map<string, number>();
    canonicalSlots.forEach((slot, index) => {
        if (!slot) return;
        const identity = fluorophoreIdentity(slot);
        const firstIndex = firstIndexByIdentity.get(identity);
        if (firstIndex !== undefined) {
            throw new Error(
                `OpenPanel project restore would merge fluorophore ${JSON.stringify(slots[index])} at detector slot ${index + 1} into ${JSON.stringify(slot)} already used by ${JSON.stringify(slots[firstIndex])} at detector slot ${firstIndex + 1}. Remove one slot before restoring this project.`,
            );
        }
        firstIndexByIdentity.set(identity, index);
    });
    return canonicalSlots;
}

function preserveMarkersWithinSlots(
    markers: Record<number, string>,
    maxPanelSize: number,
): Record<number, string> {
    return Object.fromEntries(
        Object.entries(markers).filter(([index]) => {
            const slotIndex = Number(index);
            return Number.isInteger(slotIndex) && slotIndex >= 0 && slotIndex < maxPanelSize;
        }),
    ) as Record<number, string>;
}

function panelValidationError(
    context: string,
    diagnostics: Array<{ requested: string; reason: string }>,
): Error {
    const details = diagnostics.map((diagnostic) => (
        `${JSON.stringify(diagnostic.requested)}: ${diagnostic.reason}`
    )).join('; ');
    return new Error(`OpenPanel project ${context} rejected ${diagnostics.length} fluorophore(s): ${details}`);
}

async function canonicalizeImportedInactivePanels(
    state: ProjectState,
    activeCytometer: string,
    assets?: OpenPanelAssetResolver,
): Promise<Record<string, CytometerPanelState>> {
    const canonicalPanels: Record<string, CytometerPanelState> = {};
    const seenPanelCytometers = new Map<string, string>();
    for (const [panelCytometer, panelState] of Object.entries(state.cytometerPanels)) {
        const panelConfiguration = resolveKnownConfiguration(panelCytometer, panelState.configuration);
        if (!panelConfiguration) {
            throw new Error(`OpenPanel project uses an unsupported configuration '${panelState.configuration}' for '${panelCytometer}'.`);
        }
        const panelPayload = assets
            ? await buildPanelPayload(panelCytometer, panelConfiguration, panelState.slots.filter((slot) => slot.trim()), true, assets)
            : await buildPanelPayload(panelCytometer, panelConfiguration, panelState.slots.filter((slot) => slot.trim()), true);
        const panelValidation = validatePanelFluorophores(panelState.slots, panelPayload.fluorophores);
        if (panelValidation.diagnostics.length > 0) {
            throw panelValidationError(`inactive '${panelCytometer}' panel import`, panelValidation.diagnostics);
        }
        if (panelValidation.accepted.length > panelPayload.max_panel_size) {
            throw new Error(`Panel '${panelCytometer}' has ${panelValidation.accepted.length} colors, but its configuration has only ${panelPayload.max_panel_size} detectors.`);
        }
        let acceptedIndex = 0;
        const panelSlots = panelState.slots.map((slot) => (
            slot.trim() ? panelValidation.accepted[acceptedIndex++] : ''
        ));
        assertPanelSlotsWithinCapacity(panelSlots, panelPayload.max_panel_size);
        assertPanelMarkersWithinCapacity(panelState.markers, panelPayload.max_panel_size);
        const panelWizardRequested = panelState.wizard?.markers
            .map((marker) => marker.currentFluorophore)
            .filter(Boolean) ?? [];
        const panelWizardValidation = validatePanelFluorophores(panelWizardRequested, panelPayload.fluorophores);
        if (panelWizardValidation.diagnostics.length > 0) {
            throw panelValidationError(`inactive '${panelCytometer}' wizard import`, panelWizardValidation.diagnostics);
        }
        const panelWizard = alignWizardFluorophores(
            panelState.wizard,
            panelSlots,
            panelPayload.fluorophores.map((fluorophore) => fluorophore.fluorophore),
            true,
        );
        const canonicalPanelCytometer = panelPayload.cytometer;
        const previousPanelCytometer = seenPanelCytometers.get(canonicalPanelCytometer);
        if (previousPanelCytometer) {
            throw new Error(`OpenPanel project contains cytometer panels '${previousPanelCytometer}' and '${panelCytometer}' that both resolve to '${canonicalPanelCytometer}'.`);
        }
        seenPanelCytometers.set(canonicalPanelCytometer, panelCytometer);
        if (canonicalPanelCytometer === activeCytometer) {
            if (panelCytometer !== state.cytometer) {
                throw new Error(`OpenPanel project contains cytometer panels '${state.cytometer}' and '${panelCytometer}' that both resolve to '${activeCytometer}'.`);
            }
            continue;
        }
        canonicalPanels[canonicalPanelCytometer] = {
            ...panelState,
            configuration: panelPayload.configuration,
            slots: panelSlots,
            markers: preserveMarkersWithinSlots(panelState.markers, panelPayload.max_panel_size),
            wizard: panelWizard,
        };
    }
    return canonicalPanels;
}

const PanelBuilder = ({
    mode,
    hostTheme,
    embedded = false,
    cockpitTheme = null,
    initialCytometer = 'aurora',
    initialConfiguration = '5l_uv_v_b_yg_r',
    initialProject,
    projectId,
    projectName = 'Untitled panel',
    initialError,
    recoveryMode = false,
    onRequestExit,
}: PanelBuilderProps) => {
    const host = useOpenPanelHostServices();
    const applicationContext = useOpenPanelApplicationContext();
    const lifecycle = useOpenPanelLifecycle();
    const effectiveEmbedded = (mode ?? (embedded ? 'embedded' : 'standalone')) === 'embedded';
    const effectiveCockpitTheme = hostTheme ?? cockpitTheme;
    const hostOwnsWindowClose = openPanelHostOwns(applicationContext, 'windowClose');
    const { selection: themeSelection } = useOpenPanelTheme();
    const exitHandler = onRequestExit ?? host.navigation?.requestExit ?? applicationContext.onRequestExit;
    const [payload, setPayload] = useState<PanelPayload | null>(null);
    const [cytometer, setCytometer] = useState(() => getCytometerName(initialProject?.cytometer ?? initialCytometer));
    const [configuration, setConfiguration] = useState(() => getCytometerName(initialProject?.configuration ?? initialConfiguration));
    const [slots, setSlots] = useState<string[]>(() => {
        return initialProject ? [...initialProject.slots] : Array(emptySlots).fill('');
    });
    const slotsRef = useRef<string[]>(slots);
    const importInputRef = useRef<HTMLInputElement | null>(null);
    const suiteInputRef = useRef<HTMLInputElement | null>(null);
    const projectInputRef = useRef<HTMLInputElement | null>(null);
    const fileActionsRef = useRef<HTMLDivElement | null>(null);
    const sidebarRef = useRef<HTMLElement | null>(null);
    const panelRootRef = useRef<HTMLDivElement | null>(null);
    const sidebarResizeCleanupRef = useRef<(() => void) | null>(null);
    const [markers, setMarkers] = useState<Record<number, string>>(() => initialProject?.markers ?? {});
    const markersRef = useRef(markers);
    const [viaOpenGate, setViaOpenGate] = useState(initialProject?.viaOpenGate === true);
    const [projectProvenance, setProjectProvenance] = useState(initialProject?.provenance);
    const [panelName, setPanelName] = useState(projectName);
    const bootSelectionRef = useRef({ cytometer, configuration, slots });
    const bootPromiseRef = useRef<Promise<void> | null>(null);
    const panelRequestSequenceRef = useRef(createRefreshSequence());
    const [queries, setQueries] = useState<Record<number, string>>({});
    const [activeSlot, setActiveSlot] = useState<number | null>(null);
    const [tab, setTab] = useState<TabId>(initialProject?.tab ?? 'panel');
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(initialError ?? '');
    const [persistenceError, setPersistenceError] = useState('');
    const [savedFingerprint, setSavedFingerprint] = useState<string | null>(null);
    const [exporting, setExporting] = useState(false);
    const [importing, setImporting] = useState(false);
    const [hoveredFluor, setHoveredFluor] = useState<string | null>(null);
    const [projectTheme, setProjectTheme] = useState<'light' | 'dark'>(() => {
        if (applicationContext.theme) return applicationContext.theme;
        if (effectiveEmbedded && effectiveCockpitTheme) return effectiveCockpitTheme;
        return host.theme.read(initialProject?.theme);
    });
    const renderedTheme = themeSelection.theme;
    const [guiStateLoaded, setGuiStateLoaded] = useState(false);
    const [sidebarWidth, setSidebarWidth] = useState(initialProject?.sidebarWidth ?? 214);
    const [sidebarCollapsed, setSidebarCollapsed] = useState(initialProject?.sidebarCollapsed ?? false);
    const [plotScale, setPlotScale] = useState(
        initialProject?.plotScaleMode === 'fit-width' ? initialProject.plotScale : DEFAULT_PLOT_SCALE,
    );
    const [showPdfConfirm, setShowPdfConfirm] = useState(false);
    const [showClearConfirmation, setShowClearConfirmation] = useState(false);
    const [clearingPanel, setClearingPanel] = useState(false);
    const [showPanelWizard, setShowPanelWizard] = useState(false);
    const [wizardState, setWizardState] = useState<WizardProjectState | null>(() => initialProject?.wizard ?? null);
    const [wizardSyncRevision, setWizardSyncRevision] = useState(0);
    const wizardStateRef = useRef(wizardState);
    const handleWizardStateChange = useCallback((state: WizardProjectState) => {
        if (recoveryMode) return;
        wizardStateRef.current = state;
        setWizardState(state);
    }, [recoveryMode]);
    const syncWizardColorsWithPanel = useCallback((
        nextSlots: string[],
        removedSlotIndex?: number,
        invalidateResults = true,
    ) => {
        if (recoveryMode) return;
        const nextState = synchronizeWizardPanelState(wizardStateRef.current, nextSlots, removedSlotIndex, invalidateResults);
        if (!nextState) return;
        wizardStateRef.current = nextState;
        setWizardState(nextState);
        setWizardSyncRevision((revision) => revision + 1);
    }, [recoveryMode]);
    const panelHistoryRef = useRef<{ past: PanelEditSnapshot[]; future: PanelEditSnapshot[] }>({
        past: [],
        future: [],
    });
    const [historyAvailability, setHistoryAvailability] = useState({ canUndo: false, canRedo: false });
    const [historyBusy, setHistoryBusy] = useState(false);
    const [cytometerPanels, setCytometerPanels] = useState<Record<string, CytometerPanelState>>(
        () => initialProject?.cytometerPanels ?? {},
    );
    const [fileMenu, setFileMenu] = useState<'import' | 'export' | null>(null);
    const [bootAttempt, setBootAttempt] = useState(0);

    useEffect(() => () => sidebarResizeCleanupRef.current?.(), []);

    useEffect(() => {
        if (recoveryMode || wizardStateRef.current?.inputsChanged === true) return;
        syncWizardColorsWithPanel(slots);
    }, [recoveryMode, slots, syncWizardColorsWithPanel]);

    useEffect(() => {
        if (typeof window.requestIdleCallback === 'function') {
            const idleCallback = window.requestIdleCallback(() => void loadPanelWizard(), { timeout: 1500 });
            return () => window.cancelIdleCallback(idleCallback);
        }
        const timer = window.setTimeout(() => void loadPanelWizard(), 600);
        return () => window.clearTimeout(timer);
    }, []);

    useEffect(() => {
        host.storage.setItem('spectreasy_cytometer', getCytometerName(cytometer));
    }, [cytometer, host.storage]);

    useEffect(() => {
        host.storage.setItem('spectreasy_configuration', getCytometerName(configuration));
    }, [configuration, host.storage]);

    useEffect(() => {
        host.storage.setItem('spectreasy_slots', JSON.stringify(slots));
    }, [host.storage, slots]);

    useEffect(() => {
        markersRef.current = markers;
    }, [markers]);

    useEffect(() => {
        wizardStateRef.current = wizardState;
    }, [wizardState]);

    useEffect(() => {
        host.storage.setItem('spectreasy_markers', JSON.stringify(markers));
    }, [host.storage, markers]);

    const projectState = useMemo<ProjectState>(() => {
        return createPanelBuilderProjectState(
            cytometer,
            configuration,
            projectTheme,
            slots,
            markers,
            tab,
            sidebarWidth,
            sidebarCollapsed,
            plotScale,
            wizardState,
            cytometerPanels,
            projectProvenance,
            viaOpenGate,
        );
    }, [cytometer, configuration, projectTheme, slots, markers, tab, sidebarWidth, sidebarCollapsed, plotScale, wizardState, cytometerPanels, projectProvenance, viaOpenGate]);
    const projectFingerprint = useMemo(() => JSON.stringify([panelName, projectState]), [panelName, projectState]);
    const dirty = savedFingerprint !== null && savedFingerprint !== projectFingerprint;
    if (guiStateLoaded && savedFingerprint === null) setSavedFingerprint(projectFingerprint);

    useEffect(() => {
        lifecycle.report({
            activeProjectId: projectId ?? null,
            activeWorkspace: cytometer && configuration ? `${cytometer}:${configuration}` : null,
            dirty,
            busy: loading || exporting || importing || historyBusy,
        });
    }, [configuration, cytometer, dirty, exporting, historyBusy, importing, lifecycle, loading, projectId]);

    const pendingSave = useRef(Promise.resolve());
    const persistProjectState = useCallback((state: ProjectState = projectState) => {
        const save = pendingSave.current.then(async () => {
            if (recoveryMode) return;
            try {
                lifecycle.report({ persistenceInFlight: true, busy: true });
                if (projectId) {
                    const stored = await host.projects.savePanelProject(projectId, panelName, state);
                    if (stored?.loadError) throw new Error(stored.loadError);
                } else {
                    await host.projects.saveActiveProject(state);
                }
                setSavedFingerprint(JSON.stringify([panelName, state]));
                setPersistenceError('');
            } catch (persistError) {
                setPersistenceError(panelErrorMessage(persistError, 'Could not save this panel.'));
                throw persistError;
            } finally {
                lifecycle.report({ persistenceInFlight: false, busy: loading || exporting || importing });
            }
        });
        pendingSave.current = save.catch(() => undefined);
        return save;
    }, [exporting, host.projects, importing, lifecycle, loading, panelName, projectId, projectState, recoveryMode]);

    const exitToPanelLibrary = useCallback(async () => {
        await persistProjectState();
        await exitHandler?.();
    }, [exitHandler, persistProjectState]);

    useEffect(() => {
        if (!guiStateLoaded || importing) return;
        const timer = window.setTimeout(() => {
            void persistProjectState().catch(() => undefined);
        }, 500);
        return () => window.clearTimeout(timer);
    }, [guiStateLoaded, importing, persistProjectState]);

    const selected = useMemo(() => slots.filter(Boolean), [slots]);
    const selectedColorCount = useMemo(() => new Set(selected.map(fluorophoreIdentity)).size, [selected]);
    const panelExceedsDetectorLimit = Boolean(payload && selectedColorCount > payload.max_panel_size);

    useEffect(() => {
        slotsRef.current = slots;
    }, [slots]);

    const selectedSet = useMemo(() => new Set(selected.map(fluorophoreIdentity)), [selected]);
    const panelHasContent = selected.length > 0 || Object.keys(markers).length > 0 || wizardState !== null;

    const colorByFluor = useMemo(() => {
        const map = new Map<string, string>();
        payload?.fluorophores.forEach(f => map.set(f.fluorophore, f.peak_color || '#2688e8'));
        return map;
    }, [payload]);

    const fluorByName = useMemo(() => {
        const map = new Map<string, FluorInfo>();
        payload?.fluorophores.forEach(f => map.set(f.fluorophore, f));
        return map;
    }, [payload]);

    const spectraByName = useMemo(() => {
        const map = new Map<string, NumericRow>();
        payload?.spectra.forEach(row => map.set(row.fluorophore, row));
        return map;
    }, [payload]);

    const similarityByName = useMemo(() => {
        const map = new Map<string, NumericRow>();
        payload?.similarity.forEach(row => map.set(row.fluorophore, row));
        return map;
    }, [payload]);

    const lasers = useMemo(() => {
        if (!payload) return [];
        const present = unique(payload.detectors.map(d => d.laser));
        return laserOrder.filter(laser => present.includes(laser));
    }, [payload]);

    const emissions = useMemo(() => {
        const cytName = getCytometerName(cytometer).toLowerCase();
        if (cytName === 'aurora') {
            return [370, 395, 420, 440, 450, 480, 500, 520, 550, 570, 580, 600, 660, 680, 690, 700, 730, 750, 780, 800];
        }
        if (!payload) return [];
        const rawEmissions = payload.detectors.map(d => binEmission(d.emission, cytometer));
        return unique(rawEmissions).sort((a, b) => a - b);
    }, [payload, cytometer]);

    const selectedEntries = useMemo(() => {
        if (!payload) return [];
        return slots
            .map((fluor, slotIndex) => {
                const info = fluorByName.get(fluor);
                const peakDetector = info?.peak_detector || '';
                const det = payload.detectors.find(d => d.detector === peakDetector);
                const peakLaser = det?.laser || info?.peak_laser || '';
                let peakEmission = det?.emission || 0;
                const cytName = getCytometerName(cytometer).toLowerCase();
                if (cytName === 'aurora' && peakDetector) {
                    peakEmission = mapDetectorToEmission(peakDetector);
                } else if (peakEmission > 0) {
                    peakEmission = binEmission(peakEmission, cytometer);
                }
                return {
                    fluor,
                    slotIndex,
                    marker: markers[slotIndex] || '',
                    color: colorByFluor.get(fluor) || '#2688e8',
                    peakLaser,
                    peakEmission,
                };
            })
            .filter(entry => entry.fluor);
    }, [colorByFluor, fluorByName, markers, payload, slots, cytometer]);

    const selectedRows = useMemo(() => slots
        .map((fluor, slotIndex) => ({
            fluor,
            marker: (markers[slotIndex] || '').trim(),
        }))
        .filter(row => row.fluor), [markers, slots]);

    const compatibility = useMemo(() => payload ? checkPanel(payload, selectedRows) : null, [payload, selectedRows]);

    const selectedConfigurationLabel = useMemo(() => {
        const hit = payload?.configurations.find(config => config.id === configuration);
        return hit?.label || '';
    }, [configuration, payload]);

    const capturePanelEdit = useCallback((): PanelEditSnapshot => ({
        slots: [...slotsRef.current],
        markers: { ...markersRef.current },
        wizard: wizardStateRef.current,
        viaOpenGate,
    }), [viaOpenGate]);

    const syncHistoryAvailability = useCallback(() => {
        setHistoryAvailability({
            canUndo: panelHistoryRef.current.past.length > 0,
            canRedo: panelHistoryRef.current.future.length > 0,
        });
    }, []);

    const recordPanelEdit = useCallback(() => {
        const history = panelHistoryRef.current;
        history.past.push(capturePanelEdit());
        if (history.past.length > MAX_PANEL_HISTORY) history.past.shift();
        history.future = [];
        syncHistoryAvailability();
    }, [capturePanelEdit, syncHistoryAvailability]);

    const clearPanelHistory = useCallback(() => {
        panelHistoryRef.current = { past: [], future: [] };
        syncHistoryAvailability();
    }, [syncHistoryAvailability]);

    const requestPanel = useCallback((
        nextCytometer: string,
        nextConfiguration: string,
        nextSelected: string[],
        rejectInvalidRequested = false,
    ) => host.assets
        ? buildPanelPayload(nextCytometer, nextConfiguration, nextSelected, rejectInvalidRequested, host.assets)
        : buildPanelPayload(nextCytometer, nextConfiguration, nextSelected, rejectInvalidRequested), [host.assets]);

    const fetchPanel = async (
        nextCytometer: string,
        nextConfiguration: string,
        nextSelected: string[],
        showLoading = false,
        rejectInvalidRequested = false,
        commit = true,
    ): Promise<PanelPayload | null> => {
        const requestSequence = panelRequestSequenceRef.current.begin();
        setError('');
        if (showLoading) setLoading(true);
        try {
            const nextPayload = await requestPanel(nextCytometer, nextConfiguration, nextSelected, rejectInvalidRequested);
            if (!nextPayload) return null;
            if (!panelRequestSequenceRef.current.isCurrent(requestSequence)) return null;
            if (commit) {
                setPayload(nextPayload);
                setCytometer(getCytometerName(nextPayload.cytometer));
                setConfiguration(getCytometerName(nextPayload.configuration));
                const nextColorCount = new Set(nextSelected.filter(Boolean).map(fluorophoreIdentity)).size;
                if (nextColorCount > nextPayload.max_panel_size) {
                    setError(panelCapacityMessage(nextColorCount, nextPayload.max_panel_size));
                }
            }
            return nextPayload;
        } catch (err) {
            if (!panelRequestSequenceRef.current.isCurrent(requestSequence)) return null;
            throw err;
        } finally {
            if (showLoading && panelRequestSequenceRef.current.isCurrent(requestSequence)) {
                setLoading(false);
            }
        }
    };

    const restorePanelEdit = async (snapshot: PanelEditSnapshot) => {
        if (recoveryMode) return;
        slotsRef.current = [...snapshot.slots];
        markersRef.current = { ...snapshot.markers };
        wizardStateRef.current = snapshot.wizard;
        setViaOpenGate(snapshot.viaOpenGate);
        setSlots(snapshot.slots);
        setMarkers(snapshot.markers);
        setWizardState(snapshot.wizard);
        setQueries({});
        setActiveSlot(null);
        host.storage.setItem('spectreasy_slots', JSON.stringify(snapshot.slots));
        host.storage.setItem('spectreasy_markers', JSON.stringify(snapshot.markers));
        await fetchPanel(cytometer, configuration, snapshot.slots.filter(Boolean)).catch((historyError) => {
            setError(panelErrorMessage(historyError, 'Could not restore panel edit.'));
        });
    };

    const undoPanelEdit = async () => {
        if (recoveryMode) return;
        await runHistoryAction(historyBusy, panelHistoryRef.current.past, async (previous) => {
            panelHistoryRef.current.future.push(capturePanelEdit());
            syncHistoryAvailability();
            setHistoryBusy(true);
            try {
                await restorePanelEdit(previous);
            } finally {
                setHistoryBusy(false);
            }
        });
    };

    const redoPanelEdit = async () => {
        if (recoveryMode) return;
        await runHistoryAction(historyBusy, panelHistoryRef.current.future, async (next) => {
            panelHistoryRef.current.past.push(capturePanelEdit());
            syncHistoryAvailability();
            setHistoryBusy(true);
            try {
                await restorePanelEdit(next);
            } finally {
                setHistoryBusy(false);
            }
        });
    };

    useEffect(() => {
        const boot = async () => {
            try {
                const initial = await requestPanel(
                    bootSelectionRef.current.cytometer,
                    bootSelectionRef.current.configuration,
                    bootSelectionRef.current.slots.filter(Boolean),
                );
                setPayload(initial);
                setCytometer(getCytometerName(initial.cytometer));
                setConfiguration(getCytometerName(initial.configuration));
                const canonicalSlots = canonicalizeSlotsForPayload(slotsRef.current, initial);
                const canonicalWizard = alignWizardFluorophores(
                    wizardStateRef.current,
                    canonicalSlots,
                    initial.fluorophores.map((fluorophore) => fluorophore.fluorophore),
                    true,
                );
                slotsRef.current = canonicalSlots;
                wizardStateRef.current = canonicalWizard;
                setSlots(canonicalSlots);
                setWizardState(canonicalWizard);
                const initialColorCount = new Set(canonicalSlots.filter(Boolean).map(fluorophoreIdentity)).size;
                const trimmed = trimInitialPanel(canonicalSlots, markersRef.current, initial.max_panel_size);
                if (trimmed) {
                    slotsRef.current = trimmed.slots;
                    markersRef.current = trimmed.markers;
                    setSlots(trimmed.slots);
                    setMarkers(trimmed.markers);
                }
                if (initialColorCount > initial.max_panel_size) {
                    setError(panelCapacityMessage(initialColorCount, initial.max_panel_size));
                }
                setGuiStateLoaded(true);
            } catch (err) {
                setError(panelErrorMessage(err, 'Could not load bundled spectral libraries.'));
            } finally {
                setLoading(false);
            }
        };
        bootPromiseRef.current = ensureBootPromise(bootPromiseRef.current, boot);
    }, [bootAttempt, requestPanel]);

    const retryBoot = () => {
        bootPromiseRef.current = null;
        setPayload(null);
        setError('');
        setLoading(true);
        setBootAttempt(attempt => attempt + 1);
    };

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            const target = event.target as HTMLElement;
            const actions = panelOutsideClickActions(target, Boolean(fileActionsRef.current?.contains(target)));
            if (actions.clearActiveSlot) setActiveSlot(null);
            if (actions.clearFileMenu) setFileMenu(null);
        };
        const handleEscape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            if (showPanelWizard || importing) return;
            event.preventDefault();
            if (showClearConfirmation) {
                if (shouldDismissClearConfirmation(clearingPanel)) setShowClearConfirmation(false);
                return;
            }
            if (showPdfConfirm) {
                setShowPdfConfirm(false);
                return;
            }
            if (activeSlot !== null) {
                setActiveSlot(null);
                return;
            }
            if (fileMenu !== null) {
                setFileMenu(null);
                return;
            }
            if (exitHandler) void exitToPanelLibrary().catch(() => undefined);
        };
        document.addEventListener('mousedown', handleClickOutside);
        document.addEventListener('keydown', handleEscape);
        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
            document.removeEventListener('keydown', handleEscape);
        };
    }, [activeSlot, clearingPanel, exitHandler, exitToPanelLibrary, fileMenu, importing, showClearConfirmation, showPanelWizard, showPdfConfirm]);

    const updateSlot = async (index: number, fluor: string) => {
        if (recoveryMode) return;
        const currentSlots = slotsRef.current;
        if (shouldSkipSlotUpdate(currentSlots, index, fluor)) return;
        recordPanelEdit();
        const nextSlots = currentSlots.map((existing, i) => (i === index ? fluor : existing));
        slotsRef.current = nextSlots;
        setSlots(nextSlots);
        syncWizardColorsWithPanel(nextSlots);
        host.storage.setItem('spectreasy_slots', JSON.stringify(nextSlots));
        setQueries(prev => ({ ...prev, [index]: '' }));
        setActiveSlot(null);
        await fetchPanel(cytometer, configuration, nextSlots.filter(Boolean)).catch(err => {
            setError(panelErrorMessage(err, 'Could not update panel.'));
        });
    };

    const removeSlot = async (index: number) => {
        if (recoveryMode) return;
        recordPanelEdit();
        const nextSlots = slotsRef.current.filter((_, slotIndex) => slotIndex !== index);
        const nextMarkers = Object.fromEntries(
            Object.entries(markersRef.current)
                .map(([key, value]) => [Number(key), value] as const)
                .filter(([slotIndex]) => slotIndex !== index)
            .map(([slotIndex, value]) => [reindexRemovedSlot(slotIndex, index), value]),
        );
        slotsRef.current = nextSlots;
        markersRef.current = nextMarkers;
        setSlots(nextSlots);
        setMarkers(nextMarkers);
        syncWizardColorsWithPanel(nextSlots, index);
        setQueries((current) => Object.fromEntries(
            Object.entries(current)
                .map(([key, value]) => [Number(key), value] as const)
                .filter(([slotIndex]) => slotIndex !== index)
                .map(([slotIndex, value]) => [reindexRemovedSlot(slotIndex, index), value]),
        ));
        setActiveSlot(null);
        host.storage.setItem('spectreasy_slots', JSON.stringify(nextSlots));
        host.storage.setItem('spectreasy_markers', JSON.stringify(nextMarkers));
        await fetchPanel(cytometer, configuration, nextSlots.filter(Boolean)).catch(err => {
            setError(panelErrorMessage(err, 'Could not update panel.'));
        });
        await persistProjectState({ ...projectState, slots: nextSlots, markers: nextMarkers });
    };

    const addSlot = () => {
        if (recoveryMode) return;
        appendPanelSlot(payload, slotsRef.current, setError, (nextSlots) => {
            recordPanelEdit();
            slotsRef.current = nextSlots;
            setSlots(nextSlots);
            syncWizardColorsWithPanel(nextSlots);
            host.storage.setItem('spectreasy_slots', JSON.stringify(nextSlots));
        });
    };

    const updateMarkerWithHistory = useCallback((slotIndex: number, value: string) => {
        if (recoveryMode) return;
        if (value.length > PROJECT_RESOURCE_LIMITS.maxStringLength) {
            setError(`Marker names cannot exceed ${PROJECT_RESOURCE_LIMITS.maxStringLength} characters.`);
            return;
        }
        setError('');
        if ((markersRef.current[slotIndex] ?? '') === value) return;
        recordPanelEdit();
        const nextMarkers = { ...markersRef.current };
        if (value) nextMarkers[slotIndex] = value;
        else delete nextMarkers[slotIndex];
        markersRef.current = nextMarkers;
        setMarkers(nextMarkers);
        host.storage.setItem('spectreasy_markers', JSON.stringify(nextMarkers));
    }, [host.storage, recordPanelEdit, recoveryMode]);

    const clearPanelContent = async () => {
        if (recoveryMode) return;
        const hasContent = slotsRef.current.some(Boolean)
            || Object.keys(markersRef.current).length > 0
            || wizardStateRef.current !== null;
        if (!hasContent) return;
        recordPanelEdit();
        const nextSlots = slotsRef.current.map(() => '');
        slotsRef.current = nextSlots;
        markersRef.current = {};
        wizardStateRef.current = null;
        setSlots(nextSlots);
        setMarkers({});
        setViaOpenGate(false);
        setWizardState(null);
        setQueries({});
        setActiveSlot(null);
        host.storage.setItem('spectreasy_slots', JSON.stringify(nextSlots));
        host.storage.setItem('spectreasy_markers', '{}');
        await fetchPanel(cytometer, configuration, []).catch((clearError) => {
            setError(panelErrorMessage(clearError, 'Could not clear the panel.'));
        });
        const activeCytometer = getCytometerName(cytometer);
        await persistProjectState({
            ...projectState,
            slots: nextSlots,
            viaOpenGate: false,
            markers: {},
            wizard: null,
            cytometerPanels: {
                ...projectState.cytometerPanels,
                [activeCytometer]: {
                    configuration: getCytometerName(configuration),
                    slots: nextSlots,
                    markers: {},
                    wizard: null,
                },
            },
        });
    };

    const confirmClearPanel = async () => {
        setClearingPanel(true);
        try {
            await clearPanelContent();
            setShowClearConfirmation(false);
        } finally {
            setClearingPanel(false);
        }
    };

    const applyWizardRecommendations = async ({
        markers: wizardMarkers,
        recommendations,
        desiredSize,
    }: WizardApplication) => {
        if (recoveryMode) return;
        if (payload && desiredSize > payload.max_panel_size) {
            throw new Error(`The panel cannot exceed ${payload.max_panel_size} colors for this detector configuration.`);
        }
        recordPanelEdit();
        const recommendationByMarker = new Map(
            recommendations.map(recommendation => [recommendation.markerId, recommendation.fluorophore]),
        );
        const appliedMarkers = wizardMarkers.slice(0, desiredSize);
        const nextSlots = appliedMarkers.map(marker => (
            marker.currentFluorophore || recommendationByMarker.get(marker.id) || ''
        ));
        while (nextSlots.length < desiredSize) nextSlots.push('');

        const nextMarkers: Record<number, string> = {};
        appliedMarkers.forEach((marker, index) => {
            const name = marker.name.trim();
            if (name) nextMarkers[index] = name;
        });
        slotsRef.current = nextSlots;
        markersRef.current = nextMarkers;
        setSlots(nextSlots);
        setMarkers(nextMarkers);
        syncWizardColorsWithPanel(nextSlots, undefined, false);
        host.storage.setItem('spectreasy_slots', JSON.stringify(nextSlots));
        host.storage.setItem('spectreasy_markers', JSON.stringify(nextMarkers));
        await fetchPanel(cytometer, configuration, nextSlots.filter(Boolean)).catch((wizardError) => {
            throw new Error(panelErrorMessage(wizardError, 'Could not apply the panel recommendations.'));
        });
        await persistProjectState({ ...projectState, slots: nextSlots, markers: nextMarkers });
    };

    const filteredOptions = (slotIndex: number) => {
        const { query, currentSlot } = panelFilterValues(queries, slots, slotIndex);
        return filterPanelOptions(payload, query, selectedSet, currentSlot);
    };

    const exportPanelCsv = async () => {
        if (recoveryMode) return;
        if (selectedRows.length === 0) {
            setError('Select at least one fluorophore before exporting a panel.');
            return;
        }
        const lines = [
            ['Marker', 'Fluorophore'].map(csvEscape).join(','),
            ...selectedRows.map(row => [row.marker, row.fluor].map(csvEscape).join(',')),
        ];
        await host.files.saveBlob(new Blob([`${lines.join('\n')}\n`], { type: 'text/csv;charset=utf-8' }), {
            suggestedName: `spectreasy_${cytometer}_${configuration}_panel.csv`,
            description: 'Panel CSV',
            mimeType: 'text/csv',
            extensions: ['.csv'],
        });
    };

    const exportPanelOverview = async () => {
        if (recoveryMode) return;
        if (selectedRows.length === 0) {
            setError('Select at least one fluorophore before exporting a panel overview.');
            return;
        }
        setError('');
        setExporting(true);
        try {
            const readyPayload = assertPanelPayload(payload);
            const { createPanelOverviewPdf } = await import('./pdfExport');
            const pdf = createPanelOverviewPdf(readyPayload, selectedRows);
            await host.files.saveBlob(pdf, {
                suggestedName: `spectreasy_${cytometer}_${configuration}_panel_overview.pdf`,
                description: 'Panel overview PDF',
                mimeType: 'application/pdf',
                extensions: ['.pdf'],
            });
        } catch (err) {
            setError(panelErrorMessage(err, 'Could not export panel overview.'));
        } finally {
            setExporting(false);
        }
    };

    const beginSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (recoveryMode) return;
        withSidebarResizeTarget(sidebarCollapsed, sidebarRef.current, (sidebar) => {
            event.preventDefault();
            sidebarResizeCleanupRef.current?.();

            const handle = event.currentTarget;

            const startX = event.clientX;
            const startWidth = sidebarWidth;
            const pointerId = event.pointerId;
            const previousCursor = document.body.style.cursor;
            const previousUserSelect = document.body.style.userSelect;
            let nextWidth = startWidth;
            let animationFrame = 0;

            const applyWidth = () => {
                animationFrame = 0;
                sidebar.style.setProperty('--panel-sidebar-width', `${nextWidth}px`);
            };
            const queueWidth = () => {
                if (!animationFrame) animationFrame = window.requestAnimationFrame(applyWidth);
            };
            const move = (moveEvent: PointerEvent) => {
                nextWidth = Math.min(
                    MAX_SIDEBAR_WIDTH,
                    Math.max(MIN_SIDEBAR_WIDTH, startWidth + moveEvent.clientX - startX),
                );
                queueWidth();
            };
            const cleanup = () => {
                handle.removeEventListener('pointermove', move);
                handle.removeEventListener('pointerup', finish);
                handle.removeEventListener('pointercancel', finish);
                if (animationFrame) {
                    window.cancelAnimationFrame(animationFrame);
                    applyWidth();
                }
                if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
                sidebar.classList.remove('is-resizing');
                handle.classList.remove('is-resizing');
                document.body.style.cursor = previousCursor;
                document.body.style.userSelect = previousUserSelect;
                sidebarResizeCleanupRef.current = null;
            };
            const finish = () => {
                cleanup();
                setSidebarWidth(nextWidth);
            };

            sidebar.classList.add('is-resizing');
            handle.classList.add('is-resizing');
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            handle.setPointerCapture(pointerId);
            handle.addEventListener('pointermove', move);
            handle.addEventListener('pointerup', finish);
            handle.addEventListener('pointercancel', finish);
            sidebarResizeCleanupRef.current = cleanup;
        });
    };

    const resizeSidebarByKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (recoveryMode) return;
        const direction = event.key === 'ArrowLeft'
            ? -SIDEBAR_KEYBOARD_STEP
            : event.key === 'ArrowRight'
                ? SIDEBAR_KEYBOARD_STEP
                : 0;
        if (!direction && event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        setSidebarWidth(current => {
            if (event.key === 'Home') return MIN_SIDEBAR_WIDTH;
            if (event.key === 'End') return MAX_SIDEBAR_WIDTH;
            return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, current + direction));
        });
    };

    const exportOpenSuite = async () => {
        if (recoveryMode || !payload) return;
        try {
            setError('');
            const panel = exportSuitePanel(payload, selectedRows, viaOpenGate);
            await host.files.saveBlob(new Blob([JSON.stringify(panel, null, 2) + '\n'], { type: 'application/json' }), {
                suggestedName: projectJsonFilename(panelName).replace(/\.json$/, '.opensuite.json'),
                description: 'OpenSuite panel',
                mimeType: 'application/json',
                extensions: ['.json'],
            });
        } catch (err) {
            setError(panelErrorMessage(err, 'Could not export panel.'));
        }
    };

    const importPanel = async (file: File | null, suite = false) => {
        if (recoveryMode) return;
        if (!file || !payload) return;
        setError('');
        setImporting(true);
        try {
            const text = await host.files.readTextFileWithinLimit(
                file,
                PROJECT_RESOURCE_LIMITS.maxProjectFileBytes,
                suite ? 'OpenSuite panel' : 'Panel CSV',
            );
            const handoff = suite ? readSuitePanel(text, payload) : null;
            const imported = handoff ?? detectImportedPanelRows(text, payload.fluorophores, PROJECT_RESOURCE_LIMITS.maxStringLength);
            if (imported.rows.length > payload.max_panel_size) {
                throw new Error(`The imported panel contains ${imported.rows.length} colors, but this configuration supports at most ${payload.max_panel_size} colors (${payload.max_panel_size} detectors).`);
            }
            const nextFluorophores = imported.rows.map(row => row.fluor);
            const nextPayload = await fetchPanel(cytometer, configuration, nextFluorophores, false, true, false);
            if (!nextPayload) return;
            handoff?.validate(nextPayload);
            const nextSlots = [...nextFluorophores];
            while (nextSlots.length < Math.min(emptySlots, nextPayload.max_panel_size)) nextSlots.push('');
            const nextMarkers: Record<number, string> = {};
            imported.rows.forEach((row, index) => {
                if (row.marker) nextMarkers[index] = row.marker;
            });
            await persistProjectState(createPanelBuilderProjectState(
                cytometer, configuration, projectTheme, nextSlots, nextMarkers, tab,
                sidebarWidth, sidebarCollapsed, plotScale, null, cytometerPanels, projectState.provenance, handoff?.viaOpenGate,
            ));
            recordPanelEdit();
            setViaOpenGate(handoff?.viaOpenGate ?? false);
            setPayload(nextPayload);
            slotsRef.current = nextSlots;
            markersRef.current = nextMarkers;
            wizardStateRef.current = null;
            setSlots(nextSlots);
            setMarkers(nextMarkers);
            setWizardState(null);
            host.storage.setItem('spectreasy_slots', JSON.stringify(nextSlots));
            host.storage.setItem('spectreasy_markers', JSON.stringify(nextMarkers));
            setQueries({});
            setActiveSlot(null);
        } catch (err) {
            setError(panelErrorMessage(err, suite ? 'Could not import OpenSuite panel.' : 'Could not import panel CSV.'));
        } finally {
            setImporting(false);
            resetFileInputValue(suite ? suiteInputRef.current : importInputRef.current);
        }
    };

    const choosePanel = async (suite = false) => {
        if (recoveryMode) return;
        const file = await host.files.openTextFile(suite ? {
            description: 'OpenSuite panel',
            mimeType: 'application/json',
            extensions: ['.json'],
        } : {
            description: 'Panel CSV',
            mimeType: 'text/csv',
            extensions: ['.csv', '.tsv', '.txt'],
        }, suite ? suiteInputRef.current : importInputRef.current);
        if (hasSelectedFile(file)) await importPanel(file, suite);
    };

    const currentProjectState = (): ProjectState => projectState;

    const exportProject = async () => {
        if (recoveryMode) return;
        await host.files.saveBlob(new Blob([serializeProject(currentProjectState())], { type: 'application/json' }), {
            suggestedName: projectJsonFilename(panelName),
            description: 'OpenPanel project',
            mimeType: 'application/json',
            extensions: ['.json'],
        });
    };

    const importProject = async (file: File | null) => {
        if (recoveryMode) return;
        if (!file) return;
        setError('');
        setImporting(true);
        try {
            const state = parseProject(await host.files.readTextFileWithinLimit(
                file,
                PROJECT_RESOURCE_LIMITS.maxProjectFileBytes,
                'OpenPanel project',
            ));
            const configuration = resolveKnownConfiguration(state.cytometer, state.configuration);
            if (!configuration) {
                throw new Error(`OpenPanel project uses an unsupported configuration '${state.configuration}'.`);
            }
            const nextPayload = await fetchPanel(
                state.cytometer,
                configuration,
                state.slots.filter((slot) => slot.trim()),
                true,
                true,
                false,
            );
            if (!nextPayload) {
                throw new Error('Panel data could not be loaded for the imported configuration.');
            }
            const fluorophoreValidation = validatePanelFluorophores(state.slots, nextPayload.fluorophores);
            if (fluorophoreValidation.diagnostics.length > 0) {
                const details = fluorophoreValidation.diagnostics.map((diagnostic) => (
                    `${JSON.stringify(diagnostic.requested)}: ${diagnostic.reason}`
                )).join('; ');
                throw new Error(`OpenPanel project import rejected ${fluorophoreValidation.diagnostics.length} fluorophore(s): ${details}`);
            }
            let acceptedIndex = 0;
            const nextSlots = state.slots.map((slot) => (
                slot.trim() ? fluorophoreValidation.accepted[acceptedIndex++] : ''
            ));
            const wizardValidation = validatePanelFluorophores(
                state.wizard?.markers.map((marker) => marker.currentFluorophore).filter(Boolean) ?? [],
                nextPayload.fluorophores,
            );
            if (wizardValidation.diagnostics.length > 0) {
                const details = wizardValidation.diagnostics.map((diagnostic) => (
                    `${JSON.stringify(diagnostic.requested)}: ${diagnostic.reason}`
                )).join('; ');
                throw new Error(`OpenPanel project wizard import rejected ${wizardValidation.diagnostics.length} fluorophore(s): ${details}`);
            }
            const nextWizard = alignWizardFluorophores(
                state.wizard,
                nextSlots,
                nextPayload.fluorophores.map((fluorophore) => fluorophore.fluorophore),
                true,
            );
            const nextColorCount = new Set(nextSlots.filter(Boolean).map(fluorophoreIdentity)).size;
            if (nextColorCount > nextPayload.max_panel_size) {
                throw new Error(panelCapacityMessage(nextColorCount, nextPayload.max_panel_size));
            }
            assertPanelSlotsWithinCapacity(nextSlots, nextPayload.max_panel_size);
            assertPanelMarkersWithinCapacity(state.markers, nextPayload.max_panel_size);
            const nextMarkers = preserveMarkersWithinSlots(state.markers, nextPayload.max_panel_size);
            const nextCytometer = getCytometerName(nextPayload.cytometer);
            const nextConfiguration = getCytometerName(nextPayload.configuration);
            const nextCytometerPanels = await canonicalizeImportedInactivePanels(state, nextCytometer, host.assets);
            const activeCytometerPanel = state.cytometerPanels[state.cytometer];
            nextCytometerPanels[nextCytometer] = {
                ...(activeCytometerPanel ?? { configuration: nextConfiguration, wizard: nextWizard }),
                configuration: nextConfiguration,
                slots: nextSlots,
                markers: nextMarkers,
                wizard: nextWizard,
            };
            await persistProjectState({
                ...state,
                cytometer: nextCytometer,
                configuration: nextConfiguration,
                slots: nextSlots,
                markers: nextMarkers,
                wizard: nextWizard,
                cytometerPanels: nextCytometerPanels,
            });
            setPayload(nextPayload);
            setCytometer(nextCytometer);
            setConfiguration(nextConfiguration);
            slotsRef.current = nextSlots;
            markersRef.current = nextMarkers;
            wizardStateRef.current = nextWizard;
            setSlots(nextSlots);
            setMarkers(nextMarkers);
            setProjectProvenance(state.provenance);
            setViaOpenGate(state.viaOpenGate === true);
            setTab(state.tab);
            setProjectTheme(state.theme);
            setSidebarWidth(state.sidebarWidth);
            setSidebarCollapsed(state.sidebarCollapsed);
            setPlotScale(state.plotScale);
            setWizardState(nextWizard);
            setCytometerPanels(nextCytometerPanels);
            clearPanelHistory();
        } catch (err) {
            setError(panelErrorMessage(err, 'Could not import this OpenPanel project.'));
        } finally {
            setImporting(false);
            resetFileInputValue(projectInputRef.current);
        }
    };

    const chooseProject = async () => {
        if (recoveryMode) return;
        const file = await host.files.openTextFile({
            description: 'OpenPanel project',
            mimeType: 'application/json',
            extensions: ['.openpanel.json', '.json'],
        }, projectInputRef.current);
        if (hasSelectedFile(file)) await importProject(file);
    };

    const handleShortcut = useEffectEvent((event: KeyboardEvent) => {
        if (effectiveEmbedded || importing || loading || recoveryMode || historyBusy || !payload || event.defaultPrevented
            || showPanelWizard || showPdfConfirm || showClearConfirmation || event.altKey || !(event.metaKey || event.ctrlKey)
            || document.querySelector('[role="dialog"]')) return;
        const key = event.key.toLowerCase();
        if (key === 'z' && event.target instanceof Element && event.target.closest('input, textarea, [contenteditable]')) return;
        if (!['z', 'o', 's'].includes(key)) return;
        event.preventDefault();
        setFileMenu(null);
        if (key === 'z') void (event.shiftKey ? redoPanelEdit() : undoPanelEdit());
        if (key === 'o') void (event.shiftKey ? choosePanel(true) : chooseProject());
        if (key === 's') void (event.shiftKey ? exportOpenSuite() : persistProjectState().catch(() => undefined));
    });
    useEffect(() => {
        const listener = (event: KeyboardEvent) => handleShortcut(event);
        document.addEventListener('keydown', listener);
        return () => document.removeEventListener('keydown', listener);
    }, []);

    if (loading) {
        return <ModuleLoadingState label="Loading Spectral Panel Builder" theme={renderedTheme} />;
    }

    if (!payload) {
        return (
            <div className={`panel-builder panel-boot-failure ${renderedTheme}`}>
                <div className="panel-boot-error" role="alert">
                    <strong>Spectral Panel Builder could not load</strong>
                    <span>{bootErrorLabel(error)}</span>
                    <button type="button" onClick={retryBoot}>Try again</button>
                    {effectiveEmbedded && !hostOwnsWindowClose && exitHandler && <button type="button" className="secondary" onClick={exitHandler}>Return to cockpit</button>}
                </div>
            </div>
        );
    }

    return (
        <div inert={importing} aria-busy={importing} ref={panelRootRef} className={`panel-builder ${renderedTheme}`}>
            <header className="panel-topbar">
                <div className="panel-title-group">
                    {!effectiveEmbedded && exitHandler && (
                        <button
                            type="button"
                            className="panel-back-button"
                            onClick={() => void exitToPanelLibrary().catch(() => undefined)}
                            aria-label="Open panel library"
                            title="Panel library"
                        >
                            <ArrowLeft size={17} />
                        </button>
                    )}
                    <div>
                        <div className="panel-heading-row">
                            {!effectiveEmbedded && projectId && (
                                <input
                                    className="panel-name-input"
                                    value={panelName}
                                    onChange={(event) => setPanelName(event.target.value)}
                                    onBlur={() => {
                                        if (!panelName.trim()) setPanelName('Untitled panel');
                                    }}
                                    aria-label="Panel name"
                                    disabled={recoveryMode}
                                    spellCheck={false}
                                />
                            )}
                        </div>
                    </div>
                </div>
                <div className="panel-primary-actions">
                    <button
                        type="button"
                        className="export-button wizard-launch-button panel-wizard-header-action"
                        onClick={() => setShowPanelWizard(true)}
                        onPointerEnter={() => void loadPanelWizard()}
                        onFocus={() => void loadPanelWizard()}
                        aria-label="Open panel wizard"
                        disabled={panelExceedsDetectorLimit || recoveryMode}
                        title={panelExceedsDetectorLimit ? panelCapacityMessage(selectedColorCount, payload.max_panel_size) : 'Open panel wizard'}
                    >
                        <WandSparkles size={17} aria-hidden="true" />
                        <span>Panel wizard</span>
                    </button>
                </div>
                <div className="panel-actions">
                    <div className="history-controls" role="group" aria-label="Edit history">
                        <button
                            type="button"
                            className="export-button icon-only"
                            onClick={() => void undoPanelEdit()}
                            disabled={recoveryMode || !historyAvailability.canUndo || historyBusy}
                            aria-label="Undo last edit"
                            title="Undo"
                        >
                            <Undo2 size={16} />
                        </button>
                        <button
                            type="button"
                            className="export-button icon-only"
                            onClick={() => void redoPanelEdit()}
                            disabled={recoveryMode || !historyAvailability.canRedo || historyBusy}
                            aria-label="Redo last edit"
                            title="Redo"
                        >
                            <Redo2 size={16} />
                        </button>
                    </div>
                    <div className="plot-size-controls" role="group" aria-label="Plot size">
                        <button
                            type="button"
                            className="export-button icon-only"
                            onClick={() => setPlotScale((current) => Math.max(MIN_PLOT_SCALE, current - 10))}
                            disabled={recoveryMode || plotScale <= MIN_PLOT_SCALE}
                            aria-label="Decrease plot size"
                            title="Decrease plot size"
                        >
                            <Minus size={16} />
                        </button>
                        <button
                            type="button"
                            className="export-button icon-only"
                            onClick={() => setPlotScale((current) => Math.min(MAX_PLOT_SCALE, current + 10))}
                            disabled={recoveryMode || plotScale >= MAX_PLOT_SCALE}
                            aria-label="Increase plot size"
                            title="Increase plot size"
                        >
                            <Plus size={16} />
                        </button>
                    </div>
                    <button
                        type="button"
                        className="export-button icon-only panel-clear-button"
                        onClick={() => setShowClearConfirmation(true)}
                        disabled={recoveryMode || !panelHasContent || clearingPanel}
                        aria-label="Clear project panel"
                        title="Clear panel"
                    >
                        <Trash2 size={16} />
                    </button>
                    {!effectiveEmbedded && <ThemeSelector buttonClassName="export-button icon-only" disabled={recoveryMode} />}
                    <input
                        ref={importInputRef}
                        type="file"
                        accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values"
                        className="hidden-file-input"
                        onChange={event => void importPanel(event.target.files?.[0] || null)}
                    />
                    <input
                        ref={projectInputRef}
                        type="file"
                        accept=".openpanel.json,.json,application/json"
                        className="hidden-file-input"
                        onChange={event => void importProject(event.target.files?.[0] || null)}
                    />
                    <input
                        ref={suiteInputRef}
                        type="file"
                        accept=".opensuite.json,.json,application/json"
                        className="hidden-file-input"
                        onChange={event => void importPanel(event.target.files?.[0] || null, true)}
                    />
                    <div className="file-action-groups" ref={fileActionsRef}>
                        <div className="file-action-menu">
                            <button
                                type="button"
                                className={`export-button file-action-trigger${fileMenu === 'import' ? ' is-open' : ''}`}
                                onClick={() => setFileMenu(current => current === 'import' ? null : 'import')}
                                disabled={importing || recoveryMode}
                                aria-label={importing ? 'Importing file' : 'Import'}
                                aria-haspopup="menu"
                                aria-expanded={fileMenu === 'import'}
                                title={importing ? 'Importing…' : 'Import'}
                            >
                                <Upload size={16} />
                                <ChevronDown size={12} />
                            </button>
                            {fileMenu === 'import' && (
                                <div className="file-action-popout" role="menu" aria-label="Import options">
                                    <button type="button" role="menuitem" disabled={recoveryMode} onClick={() => {
                                        setFileMenu(null);
                                        void choosePanel();
                                    }}>
                                        <FileSpreadsheet size={17} />
                                        Import panel CSV
                                    </button>
                                    <button type="button" role="menuitem" disabled={recoveryMode} onClick={() => {
                                        setFileMenu(null);
                                        void choosePanel(true);
                                    }}>
                                        <FileJson2 size={17} />
                                        Import OpenSuite panel
                                    </button>
                                    <button type="button" role="menuitem" disabled={recoveryMode} onClick={() => {
                                        setFileMenu(null);
                                        void chooseProject();
                                    }}>
                                        <FileJson2 size={17} />
                                        Import project
                                    </button>
                                </div>
                            )}
                        </div>
                        <div className="file-action-menu">
                            <button
                                type="button"
                                className={`export-button file-action-trigger${fileMenu === 'export' ? ' is-open' : ''}`}
                                onClick={() => setFileMenu(current => current === 'export' ? null : 'export')}
                                aria-label="Export"
                                disabled={recoveryMode}
                                aria-haspopup="menu"
                                aria-expanded={fileMenu === 'export'}
                                title="Export"
                            >
                                <Download size={16} />
                                <ChevronDown size={12} />
                            </button>
                            {fileMenu === 'export' && (
                                <div className="file-action-popout" role="menu" aria-label="Export options">
                                    <button type="button" role="menuitem" disabled={recoveryMode} onClick={() => {
                                        setFileMenu(null);
                                        void exportPanelCsv();
                                    }}>
                                        <FileSpreadsheet size={17} />
                                        Export panel CSV
                                    </button>
                                    <button type="button" role="menuitem" disabled={recoveryMode} onClick={() => {
                                        setFileMenu(null);
                                        void exportOpenSuite();
                                    }}>
                                        <FileJson2 size={17} />
                                        Export OpenSuite panel
                                    </button>
                                    <button type="button" role="menuitem" disabled={recoveryMode} onClick={() => {
                                        setFileMenu(null);
                                        void exportProject();
                                    }}>
                                        <FileJson2 size={17} />
                                        Export project
                                    </button>
                                </div>
                            )}
                        </div>
                    </div>
                    <button type="button" className="export-button primary icon-only" onClick={() => {
                        if (selectedRows.length === 0) {
                            void exportPanelOverview();
                            return;
                        }
                        setShowPdfConfirm(true);
                    }} disabled={exporting || recoveryMode} aria-label={exporting ? 'Exporting overview PDF' : 'Export overview PDF'} title={exporting ? 'Exporting…' : 'Export overview PDF'}>
                        <PdfIcon size={20} />
                    </button>
                    {effectiveEmbedded && !hostOwnsWindowClose && exitHandler && <button
                        type="button"
                        className="export-button applet-close-button"
                        onClick={exitHandler}
                        aria-label="Close panel builder and return to cockpit"
                        autoFocus
                    >
                        <X size={16} /> Close
                    </button>}
                </div>
            </header>
            <div className="panel-shell">
                <aside
                    ref={sidebarRef}
                    className={`panel-sidebar ${sidebarCollapsed ? 'is-collapsed' : ''}`}
                    style={{ '--panel-sidebar-width': `${sidebarWidth}px` } as CSSProperties}
                >
                    <button
                        type="button"
                        className="panel-sidebar-toggle"
                        onClick={() => setSidebarCollapsed(previous => !previous)}
                        disabled={recoveryMode}
                        aria-label={sidebarCollapsed ? 'Show fluorophore sidebar' : 'Hide fluorophore sidebar'}
                        title={sidebarCollapsed ? 'Show fluorophore sidebar' : 'Hide fluorophore sidebar'}
                    >
                        {sidebarCollapsed ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
                    </button>
                    <div className="selector-list">
                        {slots.map((fluor, index) => {
                            const display = selectorDisplayValue(activeSlot, index, queries, fluor);
                            const color = colorByFluor.get(fluor) || '#d1d5db';
                            const isHovered = hoveredFluor === fluor;
                            return (
                                <div
                                    className={`selector-row${fluor ? ' has-fluor' : ''}${isHovered ? ' is-fluor-hovered' : ''}`}
                                    key={`slot-${index}`}
                                    onMouseEnter={() => fluor && setHoveredFluor(fluor)}
                                    onMouseLeave={() => fluor && setHoveredFluor(null)}
                                    style={fluor ? ({ '--fluor-color': color } as CSSProperties) : undefined}
                                >
                                    <div className="selector-swatch" style={{ background: color }} />
                                    <div>
                                    <input
                                            className="selector-input"
                                            value={display}
                                            placeholder="Select fluorophore"
                                            disabled={recoveryMode}
                                            onFocus={() => {
                                                setActiveSlot(index);
                                                setQueries(prev => ({ ...prev, [index]: fluor }));
                                            }}
                                            onChange={event => {
                                                setActiveSlot(index);
                                                setQueries(prev => ({ ...prev, [index]: event.target.value }));
                                            }}
                                            onKeyDown={event => {
                                                if (event.key !== 'Enter') return;
                                                const first = filteredOptions(index)[0];
                                                if (first) void updateSlot(index, first.fluorophore);
                                            }}
                                        />
                                        {activeSlot === index && (
                                            <div className="fluor-dropdown">
                                                {filteredOptions(index).map(option => (
                                                    <button
                                                        type="button"
                                                        className="fluor-option"
                                                        key={option.fluorophore}
                                                        onMouseDown={event => event.preventDefault()}
                                                        onClick={() => void updateSlot(index, option.fluorophore)}
                                                    >
                                                        <span className="fluor-option-swatch" style={{ background: option.peak_color || '#d1d5db' }} />
                                                        <span className="fluor-option-name">{option.fluorophore}</span>
                                                        {option.mapping_confidence === 'estimated' && (
                                                            <span
                                                                className="fluor-option-confidence"
                                                                title={option.mapping_note || 'Estimated from public fluorophore emission data and detector filters.'}
                                                            >
                                                                estimated
                                                            </span>
                                                        )}
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                    <button className="clear-slot" type="button" onClick={() => void removeSlot(index)} aria-label="Remove fluorophore row" disabled={recoveryMode}>
                                        <X size={13} />
                                    </button>
                                </div>
                            );
                        })}
                        <button
                            type="button"
                            className="fluor-option"
                            onClick={addSlot}
                            disabled={recoveryMode || slots.length >= payload.max_panel_size}
                            title={slots.length >= payload.max_panel_size ? `Maximum panel size: ${payload.max_panel_size} detectors` : 'Add fluorophore row'}
                        >
                            <span><Plus size={16} /> Add fluorophore row</span>
                        </button>
                    </div>
                    {!sidebarCollapsed && selected.length > 0 && compatibility && (
                        <details className="panel-checks">
                            <summary aria-live="polite">
                                {compatibility.issues.length
                                    ? `${compatibility.issues.length} panel issue${compatibility.issues.length === 1 ? '' : 's'}`
                                    : 'Channel assignments'}
                            </summary>
                            <div>{selectedConfigurationLabel}</div>
                            <ul>
                                {compatibility.issues.map((issue, i) => <li key={i}>{issue}</li>)}
                                {!compatibility.issues.length && compatibility.channels.map(channel => (
                                    <li key={channel.id}>{channel.marker} · {channel.name}
                                        {channel.name !== channel.fluorophore && ` · ${channel.fluorophore}`}
                                    </li>
                                ))}
                            </ul>
                        </details>
                    )}
                    <div className="panel-sidebar-color-count" aria-live="polite">
                        ({selected.length} {selected.length === 1 ? 'color' : 'colors'})
                    </div>
                </aside>

                {!sidebarCollapsed && (
                    <div
                        className="panel-sidebar-resizer"
                        role="separator"
                        aria-label="Resize fluorophore sidebar"
                        aria-orientation="vertical"
                        aria-valuemin={MIN_SIDEBAR_WIDTH}
                        aria-valuemax={MAX_SIDEBAR_WIDTH}
                        aria-valuenow={Math.round(sidebarWidth)}
                        tabIndex={recoveryMode ? -1 : 0}
                        aria-disabled={recoveryMode}
                        onPointerDown={beginSidebarResize}
                        onKeyDown={resizeSidebarByKeyboard}
                    />
                )}

                <PanelVisualizations
                    payload={payload}
                    selected={selected}
                    selectedEntries={selectedEntries}
                    emissions={emissions}
                    lasers={lasers}
                    tab={tab}
                    setTab={setTab}
                    onMarkerChange={updateMarkerWithHistory}
                    spectraByName={spectraByName}
                    similarityByName={similarityByName}
                    colorByFluor={colorByFluor}
                    hoveredFluor={hoveredFluor}
                    theme={renderedTheme}
                    error={unique([recoveryMode ? initialError : '', error, persistenceError].filter(Boolean)).join('\n')}
                    readOnly={recoveryMode}
                    plotScale={plotScale}
                    onPlotScaleChange={setPlotScale}
                />
            </div>
            {showPanelWizard && (
                <Suspense fallback={<div className={`panel-wizard-backdrop ${renderedTheme}`} />}>
                    <PanelWizard
                        key={`panel-wizard-${wizardSyncRevision}`}
                        cytometer={cytometer}
                        configuration={configuration}
                        configurationLabel={selectedConfigurationLabel}
                        availableFluorophores={payload.fluorophores.map((item) => item.fluorophore)}
                        maxPanelSize={payload.max_panel_size}
                        measurementMode={payload.measurement_mode}
                        responseProvenance={payload.response_provenance}
                        assetResolver={host.assets}
                        slots={slots}
                        markerNames={markers}
                        theme={renderedTheme}
                        initialState={wizardState}
                        onStateChange={handleWizardStateChange}
                        onClearPanel={clearPanelContent}
                        onClose={() => {
                            setShowPanelWizard(false);
                        }}
                        onApply={applyWizardRecommendations}
                    />
                </Suspense>
            )}
            {showClearConfirmation && (
                <ClearPanelConfirmation
                    busy={clearingPanel}
                    onCancel={() => setShowClearConfirmation(false)}
                    onConfirm={confirmClearPanel}
                />
            )}
            {showPdfConfirm && (
                <div className="panel-confirm-overlay" onMouseDown={() => setShowPdfConfirm(false)}>
                    <div className="panel-confirm-modal" role="dialog" aria-modal="true" aria-labelledby="panel-pdf-confirm-title" onMouseDown={event => event.stopPropagation()}>
                        <h2 id="panel-pdf-confirm-title">Generate PDF report for panel?</h2>
                        <p>The report will contain the current panel overview and selected fluorophores.</p>
                        <div className="panel-confirm-actions">
                            <button type="button" className="panel-confirm-cancel" onClick={() => setShowPdfConfirm(false)}>Cancel</button>
                            <button type="button" className="panel-confirm-submit" onClick={() => {
                                setShowPdfConfirm(false);
                                void exportPanelOverview();
                            }}>Generate PDF</button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default PanelBuilder;
