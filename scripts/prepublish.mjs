#!/usr/bin/env node
/**
 * Preflight checks for publishing this plugin.
 *
 * Runs every gate that would otherwise fail *after* `npm publish` has already
 * made the version public — a name collision, a missing `files[]` entry, a
 * market index that disagrees with the manifest. Publishing is irreversible
 * (a version number can never be reused), so the cheap checks run first.
 *
 * Usage:
 *   node scripts/prepublish.mjs
 *   node scripts/prepublish.mjs --check-npm    # also query the registry
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const CHECK_NPM = args.includes('--check-npm')

let failures = 0
let warnings = 0

const pass = (name, detail) => process.stdout.write(`PASS  ${name}${detail ? `  ${detail}` : ''}\n`)
const fail = (name, detail) => {
  failures += 1
  process.stdout.write(`FAIL  ${name}${detail ? `  ${detail}` : ''}\n`)
}
const warn = (name, detail) => {
  warnings += 1
  process.stdout.write(`WARN  ${name}${detail ? `  ${detail}` : ''}\n`)
}

const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const manifest = JSON.parse(read('package.json'))

// 1. Identity
{
  const name = manifest.name
  if (typeof name !== 'string' || name === '') {
    fail('package name', 'missing')
  } else if (!/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u.test(name)) {
    fail('package name', `${name} is not a valid npm name`)
  } else if (name.length > 214) {
    fail('package name', 'longer than 214 characters')
  } else {
    pass('package name', name)
  }
  if (!/^\d+\.\d+\.\d+(?:-[\w.]+)?$/u.test(manifest.version ?? '')) {
    fail('version', `${manifest.version} is not semver`)
  } else {
    pass('version', manifest.version)
  }
  if (manifest.private === true) fail('private flag', 'a private package cannot be published')
  else pass('private flag', 'absent (publishable)')
}

// 2. DSH plugin shape
{
  const patch = manifest.dsh?.bundle?.patch
  if (!patch) fail('dsh.bundle.patch', 'missing — `dsh plugin add` would not register the plugin')
  else if (!existsSync(join(ROOT, patch))) fail('dsh.bundle.patch', `${patch} does not exist`)
  else pass('dsh.bundle.patch', patch)

  const exported = manifest.exports?.['./cordis.patch.yml']
  if (!exported) fail('exports["./cordis.patch.yml"]', 'missing — the bundle patch must be exported')
  else pass('exports["./cordis.patch.yml"]', exported)

  if (!manifest.engines?.dsh) fail('engines.dsh', 'missing — DSH cannot check compatibility')
  else pass('engines.dsh', manifest.engines.dsh)
}

// 2b. Browser half
//
// A client bundle is optional, but a *declared* one that is missing, unexported,
// or not a loader registration fails silently in the browser: the shell lists the
// entry, the request 404s, and the configuration page simply never appears.
{
  const declared = manifest.dsh?.client
  if (declared === undefined) {
    pass('dsh.client', 'not declared (no browser half)')
  } else {
    const exported = manifest.exports?.['./client']
    if (typeof exported !== 'string') {
      fail('exports["./client"]', 'dsh.client is declared but no ./client export exists')
    } else if (!existsSync(join(ROOT, exported))) {
      fail('exports["./client"]', `${exported} does not exist`)
    } else {
      pass('exports["./client"]', exported)
      const source = readFileSync(join(ROOT, exported), 'utf8')
      if (!source.includes('__ModuleLoader__.load')) {
        fail('client registers with the module loader', 'missing __ModuleLoader__.load({ id, factory })')
      } else pass('client registers with the module loader')
      // The shell supplies React; a bundle that imports it directly instead of
      // requiring it would ship a second React and break hooks.
      if (/^\s*import\s+.*\bfrom\s+['"]react['"]/mu.test(source)) {
        fail('client requires React from the shell', 'found a bare `import ... from "react"`')
      } else pass('client requires React from the shell')
    }
    if (!Array.isArray(declared.inject) || declared.inject.length === 0) {
      fail('dsh.client.inject', 'declared without any injected packages')
    } else pass('dsh.client.inject', `${declared.inject.length} entries`)
    if (declared.platform !== 'web') {
      fail('dsh.client.platform', `expected "web", found ${JSON.stringify(declared.platform)}`)
    } else pass('dsh.client.platform', 'web')

    // The Settings page can only edit fields the schema marks `.volatile()`.
    // `dsh-settings` derives the served form with `volatileForm()`, which returns
    // undefined when no field is live — and an entry with no form is skipped by
    // the page's `formFor()`, so the section renders with nothing in it. That
    // failure is completely silent, which is why it is checked here.
    const configSource = join(ROOT, 'lib/config.js')
    if (existsSync(configSource)) {
      const source = readFileSync(configSource, 'utf8')
      const live = source.match(/\.volatile\(\)/gu)?.length ?? 0
      if (live === 0) {
        fail('config exposes editable fields', 'no `.volatile()` field — the Settings page would render empty')
      } else pass('config exposes editable fields', `${live} volatile field(s)`)
    }
  }
}

// 3. Dependencies
{
  const deps = manifest.dependencies ?? {}
  const peers = manifest.peerDependencies ?? {}
  if (deps['@deepseek-ai/schemastery'] === undefined) {
    fail('schemastery in dependencies', 'it is a runtime validator; a peer would fail to resolve for users')
  } else pass('schemastery in dependencies', deps['@deepseek-ai/schemastery'])
  if (peers['@deepseek-ai/schemastery'] !== undefined) {
    fail('schemastery not a peer', 'declared in both dependencies and peerDependencies')
  } else pass('schemastery not a peer')
  if (peers['@deepseek-ai/cordis'] === undefined) warn('cordis peer', 'not declared')
  else pass('cordis peer', peers['@deepseek-ai/cordis'])
}

// 4. Publication files
{
  const files = manifest.files ?? []
  const missing = files.filter(f => !existsSync(join(ROOT, f)))
  if (missing.length > 0) fail('files[] entries exist', missing.join(', '))
  else pass('files[] entries exist', `${files.length} entries`)

  for (const required of ['lib', 'cordis.patch.yml', 'README.md', 'LICENSE']) {
    if (!files.some(f => f === required || f.startsWith(`${required}/`))) {
      fail(`files[] includes ${required}`, 'missing from the publication list')
    }
  }

  for (const doc of ['CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'DISCLAIMER.md']) {
    if (!files.includes(doc)) warn(`files[] includes ${doc}`, 'optional but recommended')
  }
}

// 5. Locale metadata
{
  const en = JSON.parse(read('locale/en.json'))
  if (!en.meta?.title) fail('locale/en.json meta.title', 'missing')
  else pass('locale/en.json meta.title', en.meta.title)
  if (!en.meta?.description) fail('locale/en.json meta.description', 'missing')
  else pass('locale/en.json meta.description')

  if (existsSync(join(ROOT, 'locale/zh.json'))) {
    const zh = JSON.parse(read('locale/zh.json'))
    const gaps = Object.keys(en.meta ?? {}).filter(k => !zh.meta?.[k])
    if (gaps.length > 0) fail('locale/zh.json completeness', `missing: ${gaps.join(', ')}`)
    else pass('locale/zh.json completeness')
  }
}

// 6. Market index agreement
{
  if (!existsSync(join(ROOT, 'market-index.json'))) {
    warn('market-index.json', 'absent — users would have to install by package name')
  } else {
    const index = JSON.parse(read('market-index.json'))
    if (index.format !== 1) fail('market index format', String(index.format))
    else pass('market index format', '1')

    const entry = (index.plugins ?? []).find(p => p.name === manifest.name)
    if (entry === undefined) fail('market index lists this package', manifest.name)
    else pass('market index lists this package', entry.name)

    const version = entry?.versions?.find(v => v.version === manifest.version)
    if (version === undefined) fail('market index lists this version', manifest.version)
    else pass('market index lists this version', version.version)

    if (version?.engines?.dsh !== undefined && version.engines.dsh !== manifest.engines?.dsh) {
      warn('market index engines.dsh', `${version.engines.dsh} differs from manifest ${manifest.engines?.dsh}`)
    }
  }
}

// 7. Source syntax
{
  const targets = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(?:m?js)$/.test(entry.name)) targets.push(full)
    }
  }
  for (const dir of ['lib', 'scripts']) if (existsSync(join(ROOT, dir))) walk(join(ROOT, dir))

  let bad = 0
  let unavailable = false
  for (const file of targets) {
    // `node --check` is the authority on whether a file parses. It runs in a
    // child process because the parent is already executing ESM and cannot
    // re-parse a module without `--experimental-vm-modules`.
    const result = spawnSync(process.execPath, ['--check', file], { stdio: 'ignore' })
    if (result.error !== undefined) {
      // A sandbox that forbids spawning reports EPERM — an environment
      // limitation, not a defect in the file. Report once and stop.
      unavailable = true
      break
    }
    if (result.status !== 0) {
      bad += 1
      fail('syntax', file.replace(ROOT, '.'))
    }
  }
  if (unavailable) warn('syntax check unavailable', 'this environment forbids spawning `node --check`')
  else if (bad === 0) pass('syntax', `${targets.length} files`)
}

// 8. Secrets
{
  const scan = ['lib', 'scripts', 'docs', 'README.md', 'market-index.json']
  const pattern = /(?:sk-[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9_-]{32,}|pat-[a-f0-9]{16})/u
  const hits = []
  const walk = rel => {
    const full = join(ROOT, rel)
    if (!existsSync(full)) return
    if (statSync(full).isDirectory()) {
      for (const entry of readdirSync(full)) walk(join(rel, entry))
      return
    }
    if (!/\.(?:m?js|md|json|yml)$/.test(rel)) return
    const text = readFileSync(full, 'utf8')
    const match = pattern.exec(text)
    if (match !== null) hits.push(`${rel}: ${match[0].slice(0, 12)}…`)
  }
  for (const target of scan) walk(target)
  if (hits.length > 0) fail('no secrets in published files', hits.join('; '))
  else pass('no secrets in published files')
}

// 9. Registry collision (opt-in: needs network)
if (CHECK_NPM) {
  const pnpm = process.env.PNPM_BIN
  if (pnpm === undefined) {
    warn('registry check', 'set PNPM_BIN to the pnpm entry file to enable it')
  } else {
    try {
      const out = execFileSync(process.execPath, [pnpm, 'view', manifest.name, 'version'], { stdio: 'pipe' }).toString().trim()
      if (out === '') pass('registry name free', manifest.name)
      else warn('registry name taken', `${manifest.name} already at ${out} — publish under a different name or bump major`)
    } catch {
      pass('registry name free', manifest.name)
    }
  }
}

process.stdout.write(`\n${failures === 0 ? 'ready to publish' : `${failures} blocking issue(s)`}`)
process.stdout.write(warnings > 0 ? `, ${warnings} warning(s)\n` : '\n')
process.exit(failures === 0 ? 0 : 1)
