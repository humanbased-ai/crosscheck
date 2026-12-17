// Run after building dist/ with Node 22.15+. Only npm needs registry access.
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execa } from 'execa'
import yaml from 'js-yaml'

const prUrl = 'https://github.com/fixture/widget/pull/1'

// Preload into the installed binary. Keep the command, Git checkout, reviewer
// adapter and verdict parser real, replacing only GitHub and the model process.
function offlineServices() {
  delete process.env.NODE_OPTIONS
  const { CK_BASE: base, CK_HEAD: head, CK_CASE: scenario } = process.env
  const record = event => appendFile('events.jsonl', JSON.stringify(event) + '\n')
  if (scenario === 'init') process.env.PATH = process.env.HOME // no gh or AI login probes
  const repo = { full_name: 'fixture/widget', default_branch: 'main' }
  globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
    const path = new URL(url).pathname.replace('/repos/fixture/widget', '')
    if (path === '/pulls/1') return Response.json({
      state: 'open', title: 'Validate the quota', body: '', html_url: prUrl, user: { login: 'author' },
      base: { ref: 'main', sha: base, repo }, head: { ref: 'feature', sha: head, repo },
    })
    if (path === `/compare/${base}...${head}`) return Response.json({ merge_base_commit: { sha: base } })
    if (path === `/commits/${head}/status`) return Response.json({ statuses: [] })
    if (path === `/statuses/${head}`) {
      await record(JSON.parse(body).state)
      return Response.json({})
    }
    if (path === '/issues/1/comments' && method === 'POST') {
      await record({ comment: JSON.parse(body).body })
      return Response.json({ id: 1 })
    }
    throw new Error(`Unexpected request: ${method} ${path}`)
  }
  if (scenario === 'init') return
  globalThis.fakeModel = async (command, args, { cwd }) => {
    await record(command)
    assert.equal(command, 'codex')
    assert.equal(await readFile(join(cwd, 'quota.ts'), 'utf8'), 'export const quota = -1\n')
    if (scenario === 'failure') throw new Error('fixture reviewer failed')
    const output = args.indexOf('--output-last-message')
    assert.ok(output >= 0, 'unexpected fixer call')
    await writeFile(args[output + 1], '[P1] Negative quota in quota.ts\n\nVERDICT: BLOCK')
    return { stdout: '', stderr: '' }
  }
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'execa' && context.parentURL?.includes('/dist/reviewers/')) {
        return { shortCircuit: true, url: 'data:text/javascript,export const execa = globalThis.fakeModel' }
      }
      return next(specifier, context)
    },
  })
}

async function verify(home) {
  const install = join(home, '评审 工具')
  const remote = join(home, 'remote')
  await Promise.all([mkdir(install), mkdir(remote)])
  const env = {
    PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TMPDIR: home, TMP: home, TEMP: home, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Reviewer', GIT_AUTHOR_EMAIL: 'reviewer@example.org',
    GIT_COMMITTER_NAME: 'Reviewer', GIT_COMMITTER_EMAIL: 'reviewer@example.org',
  }
  const run = (cwd, command, args) => execa(command, args, { cwd, env, extendEnv: false })
  const root = fileURLToPath(new URL('..', import.meta.url))
  const pack = await run(root, 'npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', home])
  const archive = join(home, JSON.parse(pack.stdout)[0].filename)
  await run(install, 'npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-save', archive])
  const ck = join(install, 'node_modules', '.bin', process.platform === 'win32' ? 'ck.cmd' : 'ck')
  const cli = (scenario, ...args) => execa(ck, args, {
    cwd: home, extendEnv: false, timeout: 60_000, reject: scenario !== 'failure',
    env: { ...env, CK_CASE: scenario, NODE_OPTIONS: `--import=${import.meta.url}` },
  })
  await cli('init', 'init')
  const configPath = join(home, '.crosscheck', 'config.yml')
  const config = yaml.load(await readFile(configPath, 'utf8'))
  assert.equal(config.vendors.codex.enabled, true)
  config.clone_protocol = 'https'
  config.repository_cache = false
  config.quality = { mode: 'fixed', review_memory: false }
  config.skills.enabled = []
  config.post_review.auto_fix.delivery.mode = 'commit'
  await writeFile(configPath, yaml.dump(config))

  // Leave main checked out so an accidental push to feature could succeed.
  const git = async (...args) => (await run(remote, 'git', args)).stdout
  await git('init', '-b', 'main')
  await git('commit', '--allow-empty', '-m', 'base')
  env.CK_BASE = await git('rev-parse', 'HEAD')
  await git('switch', '-c', 'feature')
  await writeFile(join(remote, 'quota.ts'), 'export const quota = -1\n')
  await git('add', 'quota.ts')
  await git('commit', '-m', 'change quota')
  env.CK_HEAD = await git('rev-parse', 'HEAD')
  await git('update-ref', 'refs/pull/1/head', 'HEAD')
  await git('switch', 'main')
  const refs = await git('show-ref')
  Object.assign(env, {
    CROSSCHECK_APP_TOKEN: 'offline-fixture', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(remote).href}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/fixture/widget.git',
    GIT_TRACE2_EVENT: join(home, 'git.jsonl').replaceAll('\\', '/'),
  })
  await cli('review-only', 'run', prUrl, '--reviewer', 'codex', '--fixer', 'codex', '--review-only')
  const failure = await cli('failure', 'review', prUrl, '--force', '--reviewer', 'codex')
  assert.equal(failure.exitCode, 2, failure.stderr)
  assert.match(failure.stderr, /fixture reviewer failed/)
  const events = async file => (await readFile(join(home, file), 'utf8')).trim().split('\n').map(JSON.parse)
  const calls = await events('events.jsonl')
  assert.deepEqual(calls, ['pending', 'codex', { comment: calls[2]?.comment }, 'success', 'pending', 'codex', 'failure'])
  assert.match(calls[2].comment, /type=review .*verdict=BLOCK/)
  assert.ok(calls[2].comment.includes(`sha=${env.CK_HEAD}`))
  const commands = (await events('git.jsonl')).filter(e => e.event === 'cmd_name').map(e => e.name)
  assert.ok(commands.includes('clone') && !commands.includes('push'), 'expected a real clone and no push')
  assert.equal(await git('show-ref'), refs)
  assert.deepEqual(await readdir(join(home, '.crosscheck', 'locks')), [])
  assert.deepEqual((await readdir(home)).filter(name => name.startsWith('crosscheck-repo-')), [])
  console.log('Installed ck initialized in a Unicode path, posted one simulated BLOCK without pushing, and cleaned up after reviewer failure.')
}

if (process.env.CK_CASE) offlineServices()
else {
  const home = await mkdtemp(join(tmpdir(), 'ck-install-'))
  try { await verify(home) } finally { await rm(home, { recursive: true, force: true, maxRetries: 3 }) }
}
