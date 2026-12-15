/**
 * THE ENVIRONMENT OF THE SUPERVISED HOST (2026-12-13, task t10).
 *
 * WHAT THIS FILE DEFENDS:
 *
 *   1. AN UNEXPANDED VALUE NEVER REACHES A CHILD PROCESS. A value that still
 *      carries a `%NAME%` is a TEMPLATE, not a path: a child that reads it as
 *      a path writes it into its OWN working directory. That is how
 *      `%SystemDrive%/ProgramData/Microsoft/Windows/Caches/` (three `.db`
 *      files, about 950 KB) ended up in the repository.
 *   2. THE DROP IS REPORTED. A value that is silently dropped is a value
 *      nobody can debug - so every drop is reported once.
 *   3. THE OTHER VARIABLES ARE UNTOUCHED. The rule drops the bad ones; it
 *      does not empty the environment.
 *
 * THE MUST-FAIL CASE (AGENTS.md §13): if the filter is removed, the first
 * test fails - the unexpanded value reaches the child again.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  pickSupervisorEnv,
  SUPERVISOR_ENV_WHITELIST,
  UNEXPANDED_ENV_VALUE,
} from '../lib/supervisor.js'

/**
 * The environment of a machine whose `ProgramData` was never expanded.
 *
 * @returns {Record<string, string>}
 */
function machineEnv() {
  return {
    PATH: 'C:\\Windows\\System32',
    HOME: 'C:\\Users\\somebody',
    SystemRoot: 'C:\\Windows',
    TEMP: 'C:\\Users\\somebody\\AppData\\Local\\Temp',
    // THE TEMPLATE: this is the value that made the Installer write into the
    // working directory.
    ProgramData: '%SystemDrive%\\ProgramData',
    DSH_HOME: 'C:\\Users\\somebody\\.dsh',
  }
}

// ---------------------------------------------------------------------------
// ① AN UNEXPANDED VALUE NEVER REACHES A CHILD
// ---------------------------------------------------------------------------

test('an unexpanded value is not handed to the child process, and the drop is reported', () => {
  const dropped = []
  const env = pickSupervisorEnv(machineEnv(), {
    onDrop: (key, value) => dropped.push({ key, value }),
  })

  assert.equal(
    Object.prototype.hasOwnProperty.call(env, 'ProgramData'),
    false,
    'the unexpanded ProgramData is not in the environment of the child',
  )
  assert.equal(dropped.length, 1, 'the drop was reported once')
  assert.equal(dropped[0].key, 'ProgramData')
  assert.equal(dropped[0].value, '%SystemDrive%\\ProgramData')
})

test('the other variables are untouched', () => {
  const env = pickSupervisorEnv(machineEnv())

  assert.equal(env.PATH, 'C:\\Windows\\System32')
  assert.equal(env.HOME, 'C:\\Users\\somebody')
  assert.equal(env.SystemRoot, 'C:\\Windows')
  assert.equal(env.TEMP, 'C:\\Users\\somebody\\AppData\\Local\\Temp')
})

test('a variable that is not on the whitelist is not inherited at all', () => {
  const env = pickSupervisorEnv({
    PATH: 'C:\\Windows\\System32',
    SOME_INTERNAL_VARIABLE: 'secret',
  })
  assert.equal(
    Object.prototype.hasOwnProperty.call(env, 'SOME_INTERNAL_VARIABLE'),
    false,
    'only the whitelist is inherited',
  )
})

test('the two profile variables go through the same rule', () => {
  const dropped = []
  const env = pickSupervisorEnv(
    { DSH_HOME: 'C:\\Users\\somebody\\.dsh', DSH_PROFILE: '%USERPROFILE%\\profile' },
    { extra: ['DSH_HOME', 'DSH_PROFILE'], onDrop: (key) => dropped.push(key) },
  )
  assert.equal(env.DSH_HOME, 'C:\\Users\\somebody\\.dsh', 'the good one is kept')
  assert.equal(
    Object.prototype.hasOwnProperty.call(env, 'DSH_PROFILE'),
    false,
    'the template is dropped',
  )
  assert.deepEqual(dropped, ['DSH_PROFILE'])
})

// ---------------------------------------------------------------------------
// ② THE RULE ITSELF
// ---------------------------------------------------------------------------

test('the rule knows what an unexpanded value looks like', () => {
  assert.equal(UNEXPANDED_ENV_VALUE.test('%SystemDrive%\\ProgramData'), true)
  assert.equal(UNEXPANDED_ENV_VALUE.test('%ProgramData%'), true)
  assert.equal(UNEXPANDED_ENV_VALUE.test('C:\\ProgramData'), false)
  assert.equal(UNEXPANDED_ENV_VALUE.test('C:\\100%\\done'), false)
  assert.equal(UNEXPANDED_ENV_VALUE.test('%1%'), false)
  assert.equal(UNEXPANDED_ENV_VALUE.test(''), false)
})

test('the whitelist carries SystemDrive - without it Windows builds relative paths', () => {
  assert.ok(SUPERVISOR_ENV_WHITELIST.includes('SystemDrive'))
  assert.ok(SUPERVISOR_ENV_WHITELIST.includes('SystemRoot'))
  assert.ok(SUPERVISOR_ENV_WHITELIST.includes('ProgramData'))
})

test('an empty or missing value is simply not inherited', () => {
  const env = pickSupervisorEnv({ PATH: '', HOME: undefined, TEMP: 'C:\\Temp' })
  assert.equal(Object.prototype.hasOwnProperty.call(env, 'PATH'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(env, 'HOME'), false)
  assert.equal(env.TEMP, 'C:\\Temp')
})

test('a broken onDrop does not break the environment', () => {
  const env = pickSupervisorEnv(machineEnv(), {
    onDrop: () => {
      throw new Error('the warning failed')
    },
  })
  assert.equal(env.PATH, 'C:\\Windows\\System32', 'the rest of the environment is still built')
  assert.equal(
    Object.prototype.hasOwnProperty.call(env, 'ProgramData'),
    false,
    'and the template is still dropped',
  )
})
