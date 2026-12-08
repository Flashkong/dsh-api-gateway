#!/usr/bin/env node
/**
 * Install this plugin into a DSH profile, clearing pnpm's supply-chain
 * freshness gate for this exact package when it applies.
 *
 * `pnpm` refuses a version published within `minimumReleaseAge` minutes (24
 * hours by default) with `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`. That gate is
 * a deliberate supply-chain policy, and a plugin released minutes ago trips it
 * for every user who installs immediately. The documented escape hatch is
 * `minimumReleaseAgeExclude` in the profile's `pnpm-workspace.yaml`, which
 * exempts exactly the versions it names — never the whole registry.
 *
 * This script does three things a user would otherwise do by hand:
 *
 *   1. resolve the profile directory (`--profile`, else `desktop`);
 *   2. add `<name>@<version>` to `minimumReleaseAgeExclude` in that profile's
 *      `pnpm-workspace.yaml`, creating the file from the shipped defaults when
 *      the profile has none;
 *   3. run `dsh plugin --profile <name> add <spec>`.
 *
 * Usage:
 *   node scripts/install.mjs                      # install from npm, profile desktop
 *   node scripts/install.mjs --profile web
 *   node scripts/install.mjs --spec ./pkg.tgz     # install a local tarball
 *   node scripts/install.mjs --dry-run            # show the planned edits only
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(HERE, '..')
const MANIFEST = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'))

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? fallback : args[at + 1]
}
const flag = name => args.includes(`--${name}`)

const PROFILE = opt('profile', 'desktop')
const SPEC = opt('spec', `${MANIFEST.name}@${MANIFEST.version}`)
const DRY = flag('dry-run')
const EXCLUDE_KEY = 'minimumReleaseAgeExclude'

/** Absolute path of the DSH home, honouring `DSH_HOME`. */
function dshHome() {
  const configured = process.env.DSH_HOME
  return configured !== undefined && configured.trim() !== '' ? resolve(configured) : join(homedir(), '.dsh')
}

/** The profile directory a `dsh plugin` invocation would target. */
function profileDir() {
  return join(dshHome(), 'profiles', PROFILE)
}

/**
 * Defaults a profile without its own pnpm settings should start from.
 *
 * These mirror what DSH writes when it initializes a profile; the two keys that
 * matter for an install are the hoisted linker (DSH resolves plugins from a flat
 * tree) and disabled peer auto-install.
 */
function defaultWorkspace(profile) {
  return [
    'packages:',
    '  - .',
    '',
    'nodeLinker: hoisted',
    'autoInstallPeers: false',
    '',
  ].join('\n')
}

/** A UTF-8 byte-order mark, which some editors prepend and pnpm's YAML reader rejects. */
const BOM = '\uFEFF'

/** Strip a leading BOM so a round trip cannot carry it into the next run. */
function stripBom(text) {
  return text.startsWith(BOM) ? text.slice(1) : text
}

/**
 * Insert one `name@version` into the `minimumReleaseAgeExclude` list, keeping
 * every other line of the document untouched.
 *
 * The value is a pnpm version-policy rule, so an entry already naming the same
 * package is merged rather than duplicated: `pkg@1.0.0` plus `pkg@1.0.1` becomes
 * `pkg@1.0.0 || 1.0.1`, which is the spelling pnpm itself normalizes to.
 *
 * @returns {{text: string, changed: boolean, entry?: string}}
 */
function withExclusion(raw, name, version) {
  const text = stripBom(raw)
  const lines = text.split(/\r?\n/)
  const headerAt = lines.findIndex(line => /^minimumReleaseAgeExclude:\s*$/.test(line))
  const rule = `${name}@${version}`

  if (headerAt === -1) {
    const trailing = text.endsWith('\n') || text === '' ? '' : '\n'
    return {
      text: `${text}${trailing}${EXCLUDE_KEY}:\n  - '${rule}'\n`,
      changed: true,
      entry: rule,
    }
  }

  // Collect the list's own `- item` lines, then look for one naming this package.
  const items = []
  let cursor = headerAt + 1
  while (cursor < lines.length && /^\s*-\s+/.test(lines[cursor])) {
    items.push({ at: cursor, value: lines[cursor].replace(/^\s*-\s+/, '').replace(/^['"]|['"]$/g, '') })
    cursor += 1
  }

  for (const item of items) {
    const quoted = item.value.startsWith('@') && !item.value.includes('@', 1)
    const bare = item.value.replace(/^['"]|['"]$/g, '')
    const at = bare.lastIndexOf('@')
    if (at <= 0) continue
    const packageName = bare.slice(0, at)
    const versions = bare.slice(at + 1)
    if (packageName !== name) continue
    const known = versions.split('||').map(part => part.trim()).filter(Boolean)
    if (known.includes(version)) {
      return { text, changed: false, entry: rule }
    }
    const merged = [...known, version].join(' || ')
    lines[item.at] = `  - '${packageName}@${merged}'`
    return { text: lines.join('\n'), changed: true, entry: `${packageName}@${merged}` }
  }

  // New package: append after the last existing item so the list stays together.
  const insertAt = items.length > 0 ? items[items.length - 1].at + 1 : headerAt + 1
  lines.splice(insertAt, 0, `  - '${rule}'`)
  return { text: lines.join('\n'), changed: true, entry: rule }
}

async function main() {
  const dir = profileDir()
  if (!existsSync(join(dir, 'package.json'))) {
    process.stderr.write(
      `no profile at ${dir}\n`
      + `open DeepSeek Harness once to create the "${PROFILE}" profile, or pass --profile <name>\n`,
    )
    process.exit(1)
  }

  const workspacePath = join(dir, 'pnpm-workspace.yaml')
  const before = existsSync(workspacePath) ? readFileSync(workspacePath, 'utf8') : defaultWorkspace(PROFILE)
  const after = withExclusion(before, MANIFEST.name, MANIFEST.version)
  // A file that already existed is written back without a BOM even when no
  // exclusion was needed, because a BOM breaks pnpm's YAML reader outright.
  const hadBom = before.startsWith('\uFEFF')

  process.stdout.write(`profile:  ${dir}\n`)
  process.stdout.write(`spec:     ${SPEC}\n`)
  if (after.changed) {
    process.stdout.write(`${EXCLUDE_KEY}: + ${after.entry}\n`)
  } else {
    process.stdout.write(`${EXCLUDE_KEY}: already names ${after.entry}\n`)
  }

  if (DRY) {
    process.stdout.write('\n--- pnpm-workspace.yaml (dry run, not written) ---\n')
    process.stdout.write(after.text)
    return
  }

  if (after.changed || hadBom) writeFileSync(workspacePath, after.text)

  const dsh = process.env.DSH_BIN ?? 'dsh'
  const argv = ['plugin', '--profile', PROFILE, 'add', SPEC]
  process.stdout.write(`\n> ${dsh} ${argv.join(' ')}\n`)
  // Inherited stdio, not captured pipes: pnpm's progress and its supply-chain
  // diagnostics are the useful output here, and capturing them would also hide
  // the interactive approval prompt a build script can raise.
  //
  // A Windows `.cmd` shim cannot be spawned directly by Node, so the shell path
  // quotes the program and each argument itself — `shell: true` with an
  // argument array is deprecated for exactly this reason.
  const result = process.platform === 'win32'
    ? spawnSync([dsh, ...argv].map(part => `"${part}"`).join(' '), { stdio: 'inherit', shell: true })
    : spawnSync(dsh, argv, { stdio: 'inherit' })
  if (result.error !== undefined) {
    process.stderr.write(`\ninstall failed: ${result.error.message}\n`)
    process.exit(1)
  }
  if (result.status !== 0) {
    process.stderr.write(
      `\ninstall failed with exit code ${result.status}\n`
      + 'if pnpm reported ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION, run the same command again — '
      + 'the exclusion is already written and pnpm re-reads it on the next run\n',
    )
    process.exit(result.status ?? 1)
  }

  process.stdout.write(
    '\ninstalled. restart DeepSeek Harness, then check the gateway:\n'
    + '  curl http://127.0.0.1:8787/api-gateway\n',
  )
}

main().catch((error) => {
  process.stderr.write(`install failed: ${error?.stack ?? error}\n`)
  process.exit(1)
})
