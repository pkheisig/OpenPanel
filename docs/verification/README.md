# OpenPanel verification, 26 December 2026

All ten baseline and ten cleanup runs passed without retries, skips or unsupported test projects. The final run includes direct Chromium and MCP transport verification. [Raw stage seconds](runs.csv) and [individual case milliseconds](cases.csv) give the revisions and timings. The evidence commit changes documentation only.

| Seconds | Baseline median, 10 | Cleanup median, 10 | With MCP, 1 |
|---|---:|---:|---:|
| All commands including install and separate performance replay | 174.48 | 139.53 | 170.09 |
| Full check excluding install and replay | 160.86 | 126.97 | 159.07 |
| Local Pages equivalent including install | 159.06 | 126.66 | 118.17 |
| Chromium application tests | 125.47 | 88.08 | 84.95 |
| Vitest | 22.25 | 24.40 | 20.62 |
| App build | 5.26 | 5.67 | 5.30 |
| Module build | 4.91 | 4.21 | 4.89 |
| MCP tests | — | — | 39.43 |

The theme matrix median fell from 49.31 to 14.28 seconds. Keyboard selection replaces repeated pointer stabilization and skips unchanged selections. All original combinations, two appearances and 16 viewport/zoom pairs remain. The instrument workflows still run individually. Resize assertions now poll geometry, autosave waits for the committed sidebar width and the wizard test performs a search. The performance test retains its fixed 60 ms preload interval. The full check measures the production build once and runs the editor budget with the browser suite. The separate performance command still rebuilds and replays one browser case for a like-for-like comparison.

## Failure history and classification

From November 27 through December 26, T3 returned one updated PR, [#15](https://github.com/pkheisig/OpenPanel/pull/15). Actions was disabled. The PR had no checks, artifacts, CI logs or review threads. Hosted wall time and spurious-failure frequency are unknown. Local CI equivalents exclude provisioning, Chromium installation, upload and deployment. The local sample had zero unexpected failures in ten unchanged baseline runs. It cannot establish a hosted failure rate. Runs were sequential on a shared Mac. The last column is a single observation.

The audit covered dev history, all seven prior in-window T3 activities including settled implementation, optimization and review work, and the available check output. Earlier runtime directories were gone. Ten good tests have direct failure evidence.

- Two fallback library cases failed with IndexedDB absent during development of c9d9451. They protect project operations and archived library authority.
- Two response-warning cases and one first-save close guard failed before 77c1f74. Incomplete marker entry hid invalid or rank-deficient responses, and clearing a returned project wrote twice.
- Two failed IndexedDB writes and three first-write cases for removal, wizard and import failed before 3d58733. They protect against hidden fallback writes and stale state.
- A synthetic detector fixture requested an unavailable dye. The one-off upgrade probe also timed out during development. These were fixture and probe issues. No unchanged-revision rerun established a flaky supported case.

Two disjoint GPT-6.1 Terra Fast audits covered the browser and TSX cases, then the remaining engine, utility, storage, Node and module cases. Decisions in the case file cover all 401 original IDs. Keep 388 including all ten good cases. Trim 12. Consolidate one Node case into Vitest, retaining both distinct laser keys. Three renamed cases are continuations of trimmed cases. Six new MCP tests bring the total to 406. Empty cells mean the ID was absent at that revision.

Retained numerical, reference, provenance and configuration cases guard distinct inputs. Storage, lifecycle, export and recovery suites exercise different boundaries. Component, picker, theme, rendering and module checks protect interactive or host contracts. Removed assertions duplicated detector values, pinned obsolete UI labels and markup or searched for a retired branch. The current dev release condition and positive UI behaviors remain covered.

## Interactive coverage

[Action matrix](actions.csv) records 168 matched operations out of 170 inventoried. Each match requires a direct Chromium interaction and a separate stdio client operating another disposable production app, with checks on both outcomes. The drivers run in sequence. The direct driver uses keyboard activation for controls also checked through MCP pointer clicks. Set OPENPANEL_ACTION_EVIDENCE=1 to print the matched checkpoints. Control values and repeated rows are parameters. Ctrl and Cmd bindings share one action, exercised with Ctrl. Repeated assertions of the same operation count once. File handoffs check the exported contents or reimported fields. Link verification ends at the intercepted browser request. The production session provides standalone actions only. The test server registers the same MCP tools against disposable browser fixtures. A one-shot HTTP 503 exercises editor boot and wizard reference retries. A host mounts the packaged module and records its exit callback after boot failure and after a successful reload. Offline reopening uses a service-worker-controlled session with the loopback preview shut down and networking disabled. No external page loads, OS picker access or user projects were needed.

The two unpaired operations are OS file picker interactions. Both app-level upload and download fallbacks passed. Escape in editor theme settings also returned to the library in both input paths. A supplemental check also changed the panel name from Alpha to Beta and applied native text undo in each driver. Both restored Alpha. A review found that SIGTERM left the stdio process alive. An open-pipe test reproduced the hang before the fix and now checks a clean exit. SIGINT and SIGTERM also stopped sessions with Chromium running. The app itself was left unchanged. Only Chromium is configured by this project. Other browsers and OS installation were not qualified.

## Reproduce

Use Node 24.18.0, installed Playwright Chromium and one worker. Run each stage even after a failure. Record elapsed wall time and use unique output paths per iteration. The Pages interval ends at Playwright. The check interval excludes install and the final standalone replay. The final revision adds the MCP stage and substitutes the checked build for the plain build.

```sh
export RAYON_NUM_THREADS=1 GOMAXPROCS=1
npm ci --no-audit --no-fund
node --test --test-reporter=tap src/detectorAxis.test.js
node_modules/.bin/vitest run --config vitest.config.ts --maxWorkers=1 --reporter=json --outputFile="$OUT/unit.json"
npm run lint
npm run build  # final revision uses node scripts/check-panel-performance.mjs --build-only
PLAYWRIGHT_JSON_OUTPUT_FILE="$OUT/browser.json" npm run test:e2e -- --workers=1 --retries=0 --trace=off --reporter=json
npm run build:module
node --test --test-reporter=tap tests-js/module-release.test.mjs
# Only after the MCP implementation
OPENPANEL_ACTION_EVIDENCE=1 node --test --test-reporter=tap tests-js/openpanel-mcp.test.mjs
npm run test:performance
```
