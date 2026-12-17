import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DEFAULT_WORKFLOW, loadWorkflow } from '../lib/workflow.js'

describe('workflow file precedence', () => {
  let home: string
  let project: string
  const file = (dir: string): string => join(dir, '.crosscheck', 'workflow.yml')

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'crosscheck-workflow-'))
    project = join(home, 'project')
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    mkdirSync(join(home, '.crosscheck'))
    mkdirSync(join(project, '.crosscheck'), { recursive: true })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })

  it('uses defaults only when neither workflow exists', () => {
    expect(loadWorkflow(project)).toEqual(DEFAULT_WORKFLOW)
    writeFileSync(file(home), 'steps: [{name: inspect, type: review}]')
    expect(loadWorkflow(project).map(s => s.name)).toEqual(['inspect'])
    writeFileSync(file(project), 'steps: [{name: local, type: review}]')
    expect(loadWorkflow(project).map(s => s.name)).toEqual(['local'])
  })

  it('reports a broken review-only workflow instead of enabling the default fixer', () => {
    writeFileSync(file(home), 'steps: [{name: inspect, type: review, max_rounds: 0}]')
    expect(() => loadWorkflow(project)).toThrow(file(home))
    expect(() => loadWorkflow(project)).toThrow(/steps\.0\.max_rounds/)
  })

  it('does not fall through to a broader global workflow on a YAML syntax error', () => {
    writeFileSync(file(home), 'steps: [{name: fix, type: fix}]')
    writeFileSync(file(project), 'steps: [')
    expect(() => loadWorkflow(project)).toThrow(file(project))
  })

  it('rejects a workflow with no executable steps', () => {
    writeFileSync(file(home), 'steps: []')
    expect(() => loadWorkflow(project)).toThrow(/steps/)
  })
})
