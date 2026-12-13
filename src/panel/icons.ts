// Line icons and process emblems drawn inline (SVG). No icon font or external asset.

export const ICON: Record<string, string> = {
  mark: '<path d="M3 12.5h3.6l2.1-6 3.5 11 2.4-6.5 1.9 1.5H21"/>',
  sliders: '<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="0.8"/><path d="M9 2.5V6M15 2.5V6M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5"/>',
  mem: '<path d="m12 3 9 4.5-9 4.5-9-4.5Z"/><path d="m3 12 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/>',
  gpu: '<rect x="5" y="5" width="14" height="14" rx="2.5"/><path d="M9 9h6v6H9Z"/><path d="M9 2v3M12 2v3M15 2v3M9 19v3M12 19v3M15 19v3M2 9h3M2 12h3M2 15h3M19 9h3M19 12h3M19 15h3"/>',
  disk: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 14.5h18"/><circle cx="7" cy="17.3" r="0.8" fill="currentColor" stroke="none"/><path d="M13 17.3h4"/>',
  therm: '<path d="M14 14.76V5a2 2 0 0 0-4 0v9.76a4 4 0 1 0 4 0Z"/><path d="M12 11v5"/>',
  activity: '<path d="M2.5 12h4l2.5-7 4 14 2.8-7H21.5"/>',
  layers: '<path d="m12 3 9 4.5-9 4.5-9-4.5Z"/><path d="m3 12 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/>',
  procs: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="m7.5 10 2.5 2-2.5 2"/><path d="M12 14h4.5"/>',
  net: '<path d="M7 16V4m0 0-3 3m3-3 3 3"/><path d="M17 8v12m0 0-3-3m3 3 3-3"/>',
  window: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9h18"/><path d="M7 6.5h.01M10 6.5h.01"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 4v16"/>',
  gauge: '<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  up: '<path d="m18 15-6-6-6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  dock: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 15h18"/><path d="M7 18.2h4"/>',
  focus: '<circle cx="12" cy="12" r="6.5"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/>',
  plug: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
  battery: '<rect x="2" y="7" width="16" height="10" rx="2"/><path d="M22 11v2"/><path d="M6 10.5v3M9.5 10.5v3"/>',
  batlow: '<rect x="2" y="7" width="16" height="10" rx="2"/><path d="M22 11v2"/><path d="M6 10.5v3"/>',
  leaf: '<path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z"/><path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12"/>',
  bolt: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  eyeoff: '<path d="m3 3 18 18"/><path d="M10.6 5.1A10.9 10.9 0 0 1 12 5c5 0 9 4.5 10 7-.4 1-1.2 2.3-2.4 3.6M6.6 6.6C4.4 8 2.8 10.1 2 12c1 2.5 5 7 10 7 1.8 0 3.4-.5 4.8-1.3"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2M20 14h2M15 13v2M9 13v2"/>',
  star: '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>'
}

export const ic = (name: string, size = 14, cls = ''): string =>
  `<svg class="i ${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${ICON[name] ?? ''}</svg>`

/** Inline 16x16 process emblem using CSS theme tokens so every theme stays crisp and legible. */
export function procIcon(name: string): string {
  const n = name.trim().toLowerCase()
  let inner = ''
  let kind = 'gen'
  if (/^(python|python\d|pypy|uvicorn|gunicorn|pytest|celery|jupyter)/.test(n)) {
    kind = 'py'
    inner =
      '<path d="M7.5 3.5h3c1.1 0 1.8.7 1.8 1.8v2.4c0 .9-.7 1.5-1.6 1.5H6.8c-1 0-1.8.8-1.8 1.8v1.2H4c-.8 0-1.5-.9-1.5-2.2s.7-2.4 1.6-2.4h1.6V6c0-1.4.8-2.5 1.8-2.5Z" fill="var(--dm-info)" stroke="none"/>' +
      '<circle cx="7.4" cy="5.4" r="0.7" fill="var(--dm-card-bg)" stroke="none"/>' +
      '<path d="M8.5 12.5h-3c-1.1 0-1.8-.7-1.8-1.8V8.3c0-.9.7-1.5 1.6-1.5h3.9c1 0 1.8-.8 1.8-1.8V3.8h1c.8 0 1.5.9 1.5 2.2s-.7 2.4-1.6 2.4h-1.6V10c0 1.4-.8 2.5-1.8 2.5Z" fill="var(--dm-warn)" stroke="none"/>' +
      '<circle cx="8.6" cy="10.6" r="0.7" fill="var(--dm-card-bg)" stroke="none"/>'
  } else if (/^(node|nodejs|npm|pnpm|yarn|tsx|ts-node|vite|next|nuxt|bun|deno)/.test(n)) {
    kind = 'node'
    inner =
      '<path d="M8 2.1 13.1 5v6L8 13.9 2.9 11V5Z" fill="color-mix(in srgb, var(--dm-ok) 15%, transparent)" stroke="var(--dm-ok)" stroke-width="1.35" stroke-linejoin="round"/>' +
      '<path d="M6.2 9.8V6.2l3.6 3.6V6.2" fill="none" stroke="var(--dm-ok)" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>'
  } else if (/^(mysql|mysqld|mariadb)/.test(n)) {
    kind = 'db'
    inner =
      '<path d="M3.2 11.4c1.2-3.5 3.8-6.4 7.5-7.4-.9 1.4-1.1 2.4-.7 3.6 1.2.4 2.1 1.2 2.8 2.5-.9-.3-1.8-.3-2.6 0 .2 1 .8 1.8 1.7 2.4-1.8-.2-3.1-.9-4.1-2-1.2.5-2.7.9-4.6.9Z" fill="color-mix(in srgb, var(--dm-info) 16%, transparent)" stroke="var(--dm-info)" stroke-width="1.25" stroke-linejoin="round"/>'
  } else if (/^(postgres|postgresql|postmaster|psql|sqlite|mongo|mongod|clickhouse)/.test(n)) {
    kind = 'pg'
    inner =
      '<ellipse cx="8" cy="4.4" rx="4.6" ry="1.9" fill="color-mix(in srgb, var(--dm-info) 16%, transparent)" stroke="var(--dm-info)" stroke-width="1.25"/>' +
      '<path d="M3.4 4.4v7.2c0 1.1 2.1 1.9 4.6 1.9s4.6-.8 4.6-1.9V4.4" fill="none" stroke="var(--dm-info)" stroke-width="1.25"/>' +
      '<path d="M3.4 8c0 1.1 2.1 1.9 4.6 1.9s4.6-.8 4.6-1.9" fill="none" stroke="var(--dm-info)" stroke-width="1.15"/>'
  } else if (/^(redis|valkey|memcached)/.test(n)) {
    kind = 'redis'
    inner =
      '<path d="m8 3 5.2 2.4L8 7.8 2.8 5.4Z" fill="color-mix(in srgb, var(--dm-crit) 20%, transparent)" stroke="var(--dm-crit)" stroke-width="1.2" stroke-linejoin="round"/>' +
      '<path d="m2.8 8.2 5.2 2.4 5.2-2.4M2.8 10.8 8 13.2l5.2-2.4" fill="none" stroke="var(--dm-crit)" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>'
  } else if (/^(agy|claude|codex|orca|cursor|copilot|ollama|vllm|llama)/.test(n)) {
    kind = 'ai'
    inner =
      '<rect x="2.2" y="2.2" width="11.6" height="11.6" rx="3.2" fill="var(--dm-ai-bg)" stroke="var(--dm-ai)" stroke-width="1.2"/>' +
      '<circle cx="8" cy="8" r="2.2" fill="none" stroke="var(--dm-ai)" stroke-width="1.35"/>' +
      '<path d="M8 4.2v1.2M8 10.6v1.2M4.2 8h1.2M10.6 8h1.2M5.4 5.4l.8.8M9.8 9.8l.8.8M10.6 5.4l-.8.8M6.2 9.8l-.8.8" stroke="var(--dm-ai)" stroke-width="1.15" stroke-linecap="round"/>'
  } else if (/^(ssh|sshd|sftp|scp|autossh)/.test(n)) {
    kind = 'ssh'
    inner =
      '<rect x="2.5" y="6.8" width="11" height="6.8" rx="1.8" fill="color-mix(in srgb, var(--dm-ok) 14%, transparent)" stroke="var(--dm-ok)" stroke-width="1.25"/>' +
      '<path d="M5.2 6.8V5.2a2.8 2.8 0 0 1 5.6 0v1.6" fill="none" stroke="var(--dm-ok)" stroke-width="1.25"/>' +
      '<circle cx="8" cy="10.2" r="1" fill="var(--dm-ok)" stroke="none"/>'
  } else if (/^(nginx|caddy|haproxy|envoy|traefik|apache|httpd)/.test(n)) {
    kind = 'web'
    inner =
      '<path d="M8 2.2 13 4.6v4c0 2.8-2.1 4.6-5 5.3-2.9-.7-5-2.5-5-5.3v-4Z" fill="color-mix(in srgb, var(--dm-ok) 14%, transparent)" stroke="var(--dm-ok)" stroke-width="1.25" stroke-linejoin="round"/>' +
      '<path d="M6.2 10.2V6.2l3.6 4V6.2" fill="none" stroke="var(--dm-ok)" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>'
  } else if (/^(go|gopls|rustc|cargo|rust-analyzer|clang|gcc|swift|zig)/.test(n)) {
    kind = 'lang'
    inner =
      '<rect x="2.4" y="2.4" width="11.2" height="11.2" rx="2.8" fill="color-mix(in srgb, var(--dm-heat) 14%, transparent)" stroke="var(--dm-heat)" stroke-width="1.2"/>' +
      '<path d="M9 4.5 5.8 8.3h2.4l-.8 3.2 3.2-3.8H8.2Z" fill="var(--dm-heat)" stroke="none"/>'
  } else if (/^(docker|containerd|podman|kube|kubectl|colima)/.test(n)) {
    kind = 'box'
    inner =
      '<path d="M8 2.4 13 5.2v5.6L8 13.6 3 10.8V5.2Z" fill="color-mix(in srgb, var(--dm-info) 14%, transparent)" stroke="var(--dm-info)" stroke-width="1.2" stroke-linejoin="round"/>' +
      '<path d="M3 5.2 8 8l5-2.8M8 8v5.6" fill="none" stroke="var(--dm-info)" stroke-width="1.15"/>'
  } else {
    inner =
      '<rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2.4" fill="var(--dm-pill-bg)" stroke="var(--dm-card-bd)" stroke-width="1.15"/>' +
      '<path d="m5.2 6.4 2.1 1.7-2.1 1.7M8.5 9.8h2.5" fill="none" stroke="var(--dm-dim)" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>'
  }
  return `<svg class="dm-proc-ic" data-proc-ic="${kind}" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">${inner}</svg>`
}
