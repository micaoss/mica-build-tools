// `locks/upstream.lock`, the third-party inputs of a repository (docs/spec/release-lock.md 4.1), and the nested
// upstream locks of its tree (4.1.2).
import { existsSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { Refused, ToolError } from '../errors.ts'
import { LOCK_HEADER } from './lock.ts'
import {
  ARCH, Checker, COMMIT, NAME, SHA256, VERSION, checkUpstreamImage, isSorted, linesOf, type Row, type SortKey,
} from './rules.ts'

const UPSTREAM_COLUMNS: Record<string, number> = { image: 5, source: 6, git: 5 }
const ORDER = Object.keys(UPSTREAM_COLUMNS)

/** Checks one locks/upstream.lock and returns its rows. */
export function checkUpstream(path: string, check: Checker = new Checker()): Row[] {
  const rows = linesOf(path, LOCK_HEADER, check)
  for (const row of rows) {
    if (row[0] === 'release') check.refuse('upstream-release-row', path)
    if (!Object.hasOwn(UPSTREAM_COLUMNS, row[0]!)) check.refuse('kind-unknown', row[0])
    if (row.length !== UPSTREAM_COLUMNS[row[0]!]) check.refuse('column-count', row.join('\t'))
  }
  const keys = new Set<string>(), sortKeys: SortKey[] = []
  for (const row of rows) {
    const kind = row[0]!
    const text = row.join('\t')
    let key: string[]
    if (kind === 'image') {
      if (row[1] !== 'upstream') check.refuse('image-source', text)
      checkUpstreamImage(row, check)
      key = [row[1]!, row[2]!, row[3]!]
    }
    else if (kind === 'source') {
      check.field(NAME.test(row[1]!) && (ARCH.has(row[2]!) || row[2] === 'all') && VERSION.test(row[3]!)
        && SHA256.test(row[4]!) && row[5]!.startsWith('https://'), text)
      key = [row[1]!, row[2]!]
    }
    else {
      check.field(NAME.test(row[1]!) && row[2]!.startsWith('https://') && row[3] && COMMIT.test(row[4]!), text)
      key = [row[1]!]
    }
    const full = JSON.stringify([kind, ...key])
    if (keys.has(full)) check.refuse('duplicate-key', text)
    keys.add(full)
    sortKeys.push([ORDER.indexOf(kind), ...key])
  }
  if (!isSorted(sortKeys)) check.refuse('sort-order', path)
  return rows
}

const GIT_FIELDS: Record<string, number> = { url: 2, ref: 3, commit: 4 }
const SOURCE_FIELDS: Record<string, number> = { version: 3, sha256: 4, url: 5 }

/** One field of a `git` row: a missing row or field is an error naming it, so nothing runs on an empty pin. */
export function gitField(path: string, name: string, what: string): string {
  if (!Object.hasOwn(GIT_FIELDS, what)) throw new ToolError(`a git row has url, ref and commit, not ${what}`)
  const row = upstreamRows(path).find(r => r[0] === 'git' && r[1] === name)
  if (row === undefined) throw new ToolError(`${path} pins no git tree ${name}`)
  return row[GIT_FIELDS[what]!]!
}

/** One field of a `source` row. */
export function sourceField(path: string, name: string, arch: string, what: string): string {
  if (!Object.hasOwn(SOURCE_FIELDS, what)) throw new ToolError(`a source row has version, sha256 and url, not ${what}`)
  const row = upstreamRows(path).find(r => r[0] === 'source' && r[1] === name && r[2] === arch)
  if (row === undefined) throw new ToolError(`${path} pins no source ${name} for ${arch}`)
  return row[SOURCE_FIELDS[what]!]!
}

function upstreamRows(path: string): Row[] {
  if (!existsSync(path)) throw new ToolError(`${path} does not exist`)
  return checkUpstream(path)
}

/** One upstream lock of a tree: its path from the root and its rows. */
export type UpstreamFile = { path: string, rows: Row[] }

const UPSTREAM = 'locks/upstream.lock'

/**
 * The upstream locks of a tree (4.1.2): locks/upstream.lock when it exists, then every tracked
 * <dir>/locks/upstream.lock below the root in path order, each checked; a `source` or `git` name in two of them is
 * refused `upstream-name-shared`. Outside a git work tree only the root's.
 */
export function upstreamTree(root: string): UpstreamFile[] {
  const listed = Bun.spawnSync(['git', '-C', root, 'ls-files', '-z', '--', `:(glob)**/${UPSTREAM}`], { stdout: 'pipe', stderr: 'pipe' })
  const nested = listed.exitCode === 0
    ? listed.stdout.toString().split('\0').filter(p => p !== '' && p !== UPSTREAM && existsSync(join(root, p))).sort()
    : []
  const paths = [...existsSync(join(root, UPSTREAM)) ? [UPSTREAM] : [], ...nested]
  const files = paths.map(path => ({ path, rows: checkUpstream(join(root, path)) }))
  const owner = new Map<string, string>()
  for (const file of files) {
    for (const row of file.rows.filter(r => r[0] === 'source' || r[0] === 'git')) {
      const name = `${row[0]} ${row[1]}`
      const other = owner.get(name)
      if (other !== undefined && other !== file.path) throw new Refused('upstream-name-shared', `${name} in ${other} and ${file.path}`)
      owner.set(name, file.path)
    }
  }
  return files
}

/** The upstream lock a directory of the tree reads (4.1.2): the nearest locks/upstream.lock at or above it. */
export function nearestUpstream(root: string, dir: string): string {
  const top = resolve(root)
  for (let at = resolve(top, dir); ; at = dirname(at)) {
    if (existsSync(join(at, UPSTREAM))) return join(at, UPSTREAM)
    if (at === top || !(at + sep).startsWith(top + sep)) return join(top, UPSTREAM)
  }
}

/** The upstream lock of a tree that pins a `git` or `source` name, or the root's when none does. */
export function upstreamOf(root: string, kind: 'git' | 'source', name: string): string {
  const file = upstreamTree(root).find(f => f.rows.some(r => r[0] === kind && r[1] === name))
  return join(root, file?.path ?? UPSTREAM)
}
