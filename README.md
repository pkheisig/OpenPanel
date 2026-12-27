<p align="center">
  <img src="public/favicon-light.svg" width="72" height="72" alt="OpenPanel logo">
</p>

<h1 align="center">OpenPanel</h1>

<p align="center">Design and evaluate flow cytometry panels entirely in your browser.</p>

<p align="center">
  <a href="https://pkheisig.github.io/OpenPanel/"><strong>Open OpenPanel →</strong></a>
</p>

OpenPanel combines instrument-aware detector-response plots, panel matrices, similarity and complexity calculations, a guided Panel Wizard, and published OMIP templates. It supports spectral Cytek Aurora, BD FACSDiscover, Sony ID7000, and Thermo Fisher Attune Xenith configurations plus conventional BD FACSymphony A5 SE, BD LSRFortessa 3L/4L, BD FACSCelesta, Thermo Fisher Attune NxT, BD Accuri C6 Plus, BD FACSCalibur, BD FACSCanto II, BD FACSLyric, BD FACSVerse, BD LSR II, Beckman Coulter Navios, Beckman Coulter DxFLEX, BD FACSAria Fusion (BUV-optimized facility configuration), Bio-Rad ZE5, Thermo Fisher Attune CytPix, Agilent NovoCyte Quanteon, Miltenyi MACSQuant, and Beckman Coulter CytoFLEX LX configurations without requiring an account, installation, or application server.

## What you can do

- Build and compare panels against the selected cytometer configuration.
- Inspect combined signatures, detector assignments, response similarity, and panel complexity.
- Use the Panel Wizard to balance antigen density, co-expression, availability, brightness, and response conflicts.
- Browse all bundled flow-cytometry OMIPs, including conventional panels, and apply imported marker-color templates with source provenance.
- Keep named projects with separate workspaces for each cytometer.
- Exchange panel CSVs and complete OpenPanel JSON projects, or create a local PDF report.
- Reopen the app and cached reference data offline after the first successful visit.

## Private by design

Your markers, panels, imported files, projects, and reports stay on your device. Settings are stored in `localStorage`; projects use IndexedDB with a localStorage fallback. Imports and exports use browser file APIs, with ordinary uploads and downloads where direct file access is unavailable.

GitHub Pages only serves the static application and bundled reference data. OpenPanel has no application backend and does not upload project contents. GitHub may receive standard request metadata while serving the site; once cached, the PWA can reopen offline.

## OpenSuite application module

The standalone PWA and the reusable OpenSuite module are built from the same
application implementation. `npm run build:module` emits `dist-module/`, which
contains a prefixed-path-safe ESM module, scoped stylesheet, TypeScript
declarations, bundled reference data, an `opensuite-module.json` descriptor,
dependency and asset manifests, notices, and SHA-256 checksums. React and
ReactDOM remain external peer dependencies. The module entry has no service
worker, standalone stale-chunk recovery, or page-global startup behavior; a
host supplies persistence, file, navigation, theme, and asset services.

The public application context is versioned with `0.1.0-bootstrap`. Embedded
hosts can provide `theme`, `density`, and explicit `ownership` for global
chrome, theme control, updating, and window close; standalone mode keeps those
controls local. Module CSS is rooted at `[data-openpanel-module-root]`, and
portal menus mount below that root.

The release workflow runs on `v*` tags and manual dispatch. OpenSuite imports a
reviewed module artifact by exact version, source SHA, and content hashes; it
must not resolve a mutable branch or a local checkout for a release.

## Project files

- Panel CSV import accepts comma-, tab-, and semicolon-delimited files and exports `Marker,Fluorophore` CSVs.
- Complete projects export as `[project name]_OpenPanel.json`, including instrument workspaces, Panel Wizard data, and editor state.
- Older `.openpanel.json` projects and the previous `gui_state` JSON format remain importable.
- PDF overview reports are generated locally and include panel metadata, complexity, similarity, and instrument-response signatures.

### Exchange a panel with Spectreasy or OpenGate

In the editor, enter a marker for each selected fluorophore. Expand **Panel issues** or **Channel assignments** below the fluorophore list to check the configuration. Choose **Export → Export OpenSuite panel** to download a local `.opensuite.json` file. Spectreasy uses the file for mapping and OpenGate uses it for channel naming.

For conventional instruments, the exported channel name is the peak detector. Two fluorophores assigned to the same detector block export. For spectral instruments, the channel name is the unmixed fluorophore. Spectral components can share a peak detector. The checks use bundled responses, including estimates for conventional instruments. They cannot establish compensation quality or predict spreading error.

Choose **Import → Import OpenSuite panel** in the matching instrument configuration to restore the assignments. OpenPanel accepts its own v1 panel profile and OpenGate returns of that profile. It checks the source, reference, channel IDs and names before replacing the current panel. Use Undo to restore the previous assignments. Export a full project to retain other workspaces and wizard settings.

In the standalone editor, use Cmd or Ctrl with Z to undo, Shift+Z to redo, S to save locally, O to open a project, Shift+O to import a panel and Shift+S to export it. Text fields keep native undo and redo.

## Run locally

Node.js 22 and npm are recommended.

```sh
git clone https://github.com/pkheisig/OpenPanel.git
cd OpenPanel
npm ci
npm run dev
```

Vite serves OpenPanel at `http://127.0.0.1:5174/OpenPanel/`. Run the full validation suite with:

```sh
npx playwright install chromium
npm run check
```

The full check measures the production build and runs the editor budget in the browser suite. Run `npm run test:performance` separately to rebuild and check build time, output size and the Chromium editor budget. The browser test opens 36 synthetic assignments, cycles through views, imports 35 assignments, undoes the import and measures heap, transfer and storage. Run `npx vitest run tests/enginePerformance.vitest.ts --maxWorkers=1` for the synthetic detector lookup and configuration checks. Timings depend on the machine.

### Local checks

After `npm ci` with Chromium installed, choose a command based on the change.

| Command | Scope |
| --- | --- |
| `npm run check` | All tests, lint, both builds, package verification, performance budgets and MCP. |
| `npm run check:pages` | Pages workflow through all browser tests. Excludes module and MCP checks. |
| `npm run check:module` | Unit tests, lint, checked site build, module build and package verification. Excludes browser and MCP checks. |
| `npm run check:changed` | Local feedback since the merge base with `origin/dev`, including working changes. |

The incremental command keeps all unit tests, lint, both builds, package verification and performance budgets. For edits confined to the OMIP library, sorting or catalog, PDF export, OpenSuite exchange or project action dialog, it runs the corresponding Chromium workflows and omits MCP. Other paths, additions, deletions, untracked files, empty diffs and missing bases trigger full checks. Use `npm run check:changed -- --working-tree` to compare only the current files with HEAD. Run the full check before shipping.

Vitest uses two workers alongside lint and the builds. The module build and package check run independently of the site build. TypeScript keeps incremental checks for the site and tooling in `.cache/tsc/` across dependency installs. Each module build emits fresh declarations.

Local full and Pages checks use three Playwright workers in one temporary Chromium browser on loopback. Full checks also run direct and MCP interactions in separate contexts. On failure, the runner waits for the other checks before closing Chromium. The production stdio smoke test then launches its own browser and verifies a panel edit. Incremental browser checks, standalone tests and optional export captures stay serial.

The Pages workflow runs `npm run check:pages:build` once. Two ARM64 jobs test the resulting site with `npm run check:pages:e2e -- --shard=1/2` and `--shard=2/2`. Both must pass before deployment. Playwright takes screenshots on failure and tracing defaults to off, including on retries. To record a local failure trace, run `npm run test:e2e -- --trace retain-on-failure`.

## Private MCP session

Run `npm ci`, `npx playwright install chromium` and `npm run build` first. Point a local MCP client at `node` with the absolute path to `scripts/openpanel-mcp.mjs` as its argument, or run `npm run --silent mcp` here. Rebuild after changing the app.

Each stdio connection starts a fresh Chromium session with reduced motion on first use. The browser reads the production build through intercepted requests. No port opens. The browser cannot see your existing library. Reload keeps session projects, and closing the client discards them. Export anything you need before disconnecting. Use a trusted client and synthetic data for testing. The client can read session contents and operate visible controls, including confirmation buttons.

- Start with `openpanel_view`. Use the exact names and roles shown. Inspect the result after actions and check for alerts and dialogs. A successful click alone does not establish that an asynchronous operation succeeded.
- Use `openpanel_select` for CYTOMETER and DETECTOR CONFIGURATION if present. Activate Build panel with `openpanel_activate` and role `button`. Use `openpanel_fluorophore` for a one-based row and `openpanel_edit` for a marker. Repeated control indices are zero-based.
- Use `openpanel_project_menu` for context menus, `openpanel_details` for assignments or alternatives, `openpanel_resize` for separators, `openpanel_hover` for plot and help text, and `openpanel_key` for navigation and shortcuts. Check `openpanel_saved` for the committed project name and timestamp before `openpanel_reload`. Use `openpanel_dismiss` for dialog backdrops. Use `openpanel_reference` to obtain the destination of an OMIP link without contacting the site. The library brand link uses `openpanel_home`.
- Open Import and activate the intended menu item. Once the view reports a pending chooser, send a basename and inline text to `openpanel_upload` or omit text to cancel. Activate an export and handle any confirmation separately before calling `openpanel_download`. Files are limited to 8 MiB and the client's message limits. PDF data is base64. Native file pickers, external browsing, host-only commands and service workers are outside the session.

Run `npm run build` and `npm run build:module` before `npm run test:mcp`. The tests compare direct Chromium interaction and MCP stdio on disposable projects. Test fixtures also mount the packaged module, interrupt asset loads and reopen the cached PWA after shutting down a temporary loopback preview.

## Browser support and deployment

OpenPanel targets current Chrome, Edge, Firefox, and Safari releases. Chromium browsers can use native open/save pickers; Firefox and Safari receive upload/download fallbacks. Persistence and offline reopening require JavaScript, browser storage, and service workers. Private browsing or hardened storage policies may limit saved state, so JSON export is recommended for durable backups.

The repository is a single Vite, React, and TypeScript application with a `/OpenPanel/` production base. Calculations and reference libraries are bundled into the static `dist/` site, while `vite-plugin-pwa` supplies offline caching. [The GitHub Pages workflow](.github/workflows/pages.yml) tests, lints, builds, and runs browser workflows on every push, then deploys only `dist/` from `dev`, the repository's default release branch. No R runtime or server-side API is involved.

## Project links

- [Hosted application](https://pkheisig.github.io/OpenPanel/)
- [Detector-response data sources](public/data/SOURCES.md)
- [GitHub Pages workflow](.github/workflows/pages.yml)
- [License](LICENSE)

OpenPanel is licensed under [AGPL-3.0-or-later](LICENSE).

OpenPanel is maintained by Paul Heisig
([ORCID 0000-0002-8529-7944](https://orcid.org/0000-0002-8529-7944)).
