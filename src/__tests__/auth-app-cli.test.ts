import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { createRequire } from 'module'
import { tmpdir } from 'os'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { execa } from 'execa'
import { loadConfig } from '../config/loader.js'

// Run Commander itself: auth and app both accept --config.
const tsx = createRequire(import.meta.url).resolve('tsx/cli')
const cli = fileURLToPath(new URL('../cli.ts', import.meta.url))
const original = 'github:\n  app:\n    app_id: 101\n'
const alternate = 'mode: single-vendor\ngithub:\n  app:\n    app_id: 202\n'

describe('ck auth app configuration selection', () => {
  let home: string
  let primary: string
  let other: string

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'ck-auth-'))
    await mkdir(join(home, '.crosscheck'))
    primary = join(home, '.crosscheck', 'config.yml')
    other = join(home, 'alternate.yml')
    await Promise.all([writeFile(primary, original), writeFile(other, alternate)])
  })
  afterEach(async () => { await rm(home, { recursive: true, force: true }) })

  const auth = (...args: string[]) => execa(process.execPath, [tsx, cli, 'auth', ...args], {
    cwd: home, env: { HOME: home, USERPROFILE: home }, reject: false,
  })

  it.each([
    ['app', '--config', 'alternate.yml'],
    ['-c', 'alternate.yml', 'app'],
  ])('clears only the chosen file with auth %s %s %s', async (...args) => {
    const result = await auth(...args, '--clear')
    expect(result.exitCode, result.stderr).toBe(0)
    expect(await readFile(primary, 'utf8')).toBe(original)
    expect(loadConfig(other)).toMatchObject({ mode: 'single-vendor', github: { app: { app_id: null } } })
  })

  it('rejects --check with --clear before changing either configuration', async () => {
    const result = await auth('app', '--config', other, '--check', '--clear')
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toMatch(/--check.*--clear/)
    expect(await readFile(primary, 'utf8')).toBe(original)
    expect(await readFile(other, 'utf8')).toBe(alternate)
  })
})
