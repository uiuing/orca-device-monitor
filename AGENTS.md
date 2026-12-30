# AGENTS.md

Repository guide for `orca-device-monitor` (Orca plugin `Device Monitor`, `id: device-monitor`, `v0.1.5`).

## Layout

- `orca-plugin.json`: Orca plugin manifest v2 (`trusted-worker`, display name `Device Monitor`, `dist/panel.html` HTML panel with `whenHidden: "close"`, minimal 6 capabilities, 2 top-level settings, 1 right-aligned status bar item `devmon-summary`, plus `icon`, `cover`, and `screenshots` assets).
- `assets/`: Static PNG plugin page assets (`icon.png`, `cover.png`, `shot-1-overview-light.png` through `shot-4-themes-settings.png`).
- `src/shared/`: Pure TypeScript modules shared by worker and panel (`types.ts`, `prefs.ts`, `i18n.ts`, `format.ts`, `health.ts`, `statusbar.ts`). No Node-only APIs here so `scripts/build-panel.mjs` can bundle them into `dist/panel.html`.
- `src/worker/`: Trusted-worker entry (`index.ts`), polling/scheduling engine (`engine.ts`), 6-hour history ring buffer (`ring.ts`), read-only `node:sqlite` Orca profile focus reader (`orca-focus.ts`), Orca CLI & read-only `~/.ssh/config` discovery (`orca-cli.ts`), power policy (`policy.ts`), alert debouncing (`alerts.ts`), persistent `ssh -T` session pool (`ssh-pool.ts`), SSH transport (`remote.ts`), local & remote collectors (`collectors/`, including `macos-helper.ts` and `ps-helper.ts`), and OS parsers (`parsers/`).
- `src/panel/`: Panel UI sources (`index.html`, `styles.css`, `constants.ts`, `icons.ts`, `state.ts`, `render.ts`, `main.ts`).
- `scripts/build-panel.mjs`: Zero-dependency bundler using Node's built-in `module.stripTypeScriptTypes` to emit `dist/panel.html`.
- `test/`: Unit tests (`*.test.ts`), real-machine smoke test (`smoke/local-smoke.ts`), and headless Chrome CDP E2E suite (`e2e/panel-e2e.ts`).

## Engineering Invariants

1. **Zero runtime dependencies & zero native binaries**: Only Node built-ins (including read-only `node:sqlite`) and standard OS commands. Never add `.node`, `.so`, `.dylib`, `.dll`, `.exe`, or `.wasm` artifacts.
2. **Self-contained panel**: `dist/panel.html` must load cleanly inside an Orca Web `srcdoc` iframe with zero external requests, zero CDN fonts/scripts/icons, zero `@keyframes`, zero `infinite` animations, and zero `prefers-color-scheme`. Use only Orca's `--orca-*` tokens.
3. **Elevated compact Overview-first layout & 3-section Settings**: Default home is All-Devices Overview (`overview`), centered at `max-width: 780px`, using theme-derived elevated device cards (`--dm-canvas` / `--dm-card-bg` / `--dm-tile-bg` derived from `--orca-*` tokens across light, dark, and custom themes) with explicit SSH transport/RTT badges (omitted on local hosts). Dynamic metrics (CPU / Memory / GPU) stay strictly single-row across all widths (`320px`–`1386px`) in compact inner tiles with live values, clearly attributed CPU/GPU °C temps, and dedicated `15m / 1h / 6h` gradient sparklines (hover updates only that tile; zero Y-axis numeric clutter; cold-start X-axis scaling). Quasi-static metrics (Disk / Battery) render single-line `5px` horizontal capacity bars + hardware °C temps with no sparklines. Threshold alerts (`alerts.enabled`) default to `false` (quiet neutral status bar and panel for online hosts, preserving `offline`/`auth` connection failure indicators; toggling `alerts.enabled` on restores automatic thermal/disk status bar alerts, orange/red panel highlights, and attention grouping). Panel disk display (`metrics.disk`, default on) is decoupled from status bar fields (`statusBar.fields.temp`, `gpuTemp`, and `disk` default off). Constrain the 3-section macOS-style Settings drawer (General / Display [Status bar + Sidebar panel] / Devices) to `max-width: 400px` with a scrim on wide viewports, keep optional Network and Battery toggles off by default (battery auto-surfaces when discharging or `≤20%`), omit the Detail Agents section when zero active agents exist, and keep Detail diagnostics strictly to 4 host chips (`Processes`, `Disk`, `Cores`, `Sensors`).
4. **Hardware-attributed temperatures & thresholds**: `TempReading.src` is strictly `'cpu' | 'gpu' | 'disk' | 'battery' | 'other'` with per-component thresholds (`cpu`/`gpu` `[80, 92]°C`, `disk` `[60, 70]°C`, `battery` `[40, 45]°C`). Never render text thermal ladders or fake stale GPU temperatures when a sensor is absent or power-gated (Apple Silicon GPU power gating sets `GpuInfo.tempDormant` and shows a muted dormant pill). On Linux, `acpitz`/`thermal_zone` only fall back to `'cpu'` when no dedicated CPU sensor (`coretemp`/`k10temp`/`zenpower`/`cpu_thermal`) exists. On macOS, prefer CLI probes then the on-demand persistent `IOKit` AppleSMC/IOHID Python helper (`macos-helper.ts`, 60 s idle) with `#KEY` enumeration, `tcal` filtering, `flt `/`sp78` decoding, and JXA fallback.
5. **Panel bundler constraints**: Modules imported by `src/panel/main.ts` must use relative named ES imports (`import { ... } from './...'`) and named `export const`/`export function` declarations so `scripts/build-panel.mjs` works with zero `node_modules`. Always run `npm run build` after editing `src/panel/` or `src/shared/` and verify `npm run check:build`.
6. **Preferences (`devmon.prefs.v6`), focus & discovery**: Persist preferences under `devmon.prefs.v6` (migrating cleanly from `devmon.prefs.v5` while initializing `alerts.enabled: false`, and migrating user-owned device customizations and `tempUnit` from `devmon.prefs.v4`, `devmon.prefs.v3`, `devmon.prefs.v2`, or `devmon.prefs.v1`). Read Orca remote focus strictly read-only from `profile-state.db` with WAL-aware mtime caching. Always invoke the Orca CLI via `resolveOrcaCli()`. Never auto-add unbound `~/.ssh/config` aliases to the default overview host list.
7. **UI copy & locale**: Follow `window.orca.locale` automatically (no manual language switcher). Keep user-facing terminology consistent (`CPU`, `内存`, `温度`, `磁盘`, `GPU`, `电池`, `网络`) and never expose internal implementation jargon in UI copy.
8. **Clean plugin root for `orca plugin inspect`**: Do not leave `node_modules/` in the plugin directory at rest (`orca plugin inspect` rejects symlinks such as `node_modules/.bin/tsc`).
9. **English Conventional Commits**: All commit messages, code comments, and PR titles in this repository must follow Conventional Commits 1.0 in English (`<type>(<scope>): <imperative summary>`).

## Commands

- Build panel: `npm run build` / verify freshness: `npm run check:build`
- Static typecheck (requires `devDependencies`): `npm run typecheck`
- Unit tests: `npm run test:node` (or `orca plugin test .` when the Orca CLI runtime includes declarative test hooks)
- Smoke test: `npm run smoke`
- Headless Chrome E2E: `npm run e2e` (`KEEP_SHOTS=1 npm run e2e` to retain PNG screenshots in `/tmp`)
- Orca packaging gates: `orca plugin validate .`, `orca plugin inspect .`, `orca plugin check .`
