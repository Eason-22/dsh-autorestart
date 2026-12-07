// 核验 1.2.0 是否真的发出去了：只认 GitHub 上的既成事实，不看任何自述。
// 通过条件（三者同时成立就 exit 0）：
//   ① releases/tags/v1.2.0 存在、且 prerelease=false
//   ② 该 tag 指向的提交 == 本地 HEAD
//   ③ Release 流水（发 Release 触发的那条）结论 success —— 它绿了才代表 npm 发出去了
// 用法：node docs/measurements/shots/verify-release-1.2.0.mjs
import https from 'node:https'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const OWNER = 'Eason-22'
const REPO = 'dsh-autorestart'
const TAG = 'v1.2.0'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

const get = (apiPath) =>
  new Promise((resolve, reject) => {
    const req = https.get(
      'https://api.github.com/repos/' + OWNER + '/' + REPO + apiPath,
      { headers: { 'User-Agent': 'dsh-autorestart-release-check', Accept: 'application/vnd.github+json' } },
      (res) => {
        let body = ''
        res.on('data', (d) => (body += d))
        res.on('end', () => {
          try {
            resolve(JSON.parse(body))
          } catch (error) {
            reject(new Error('bad json: ' + body.slice(0, 120)))
          }
        })
      },
    )
    req.on('error', reject)
    req.setTimeout(15000, () => req.destroy(new Error('timeout')))
  })

const failures = []
const lines = []

try {
  const release = await get('/releases/tags/' + TAG)
  if (release.tag_name !== TAG) failures.push('release not found for ' + TAG)
  if (release.prerelease !== false) failures.push('release is marked prerelease: ' + release.prerelease)
  lines.push('release: tag=' + release.tag_name + ' prerelease=' + release.prerelease + ' published=' + release.published_at)

  const localHead = execSync('git rev-parse HEAD', { cwd: repoRoot }).toString().trim()
  const tagRef = await get('/git/refs/tags/' + TAG)
  const tagSha = tagRef && tagRef.object && tagRef.object.sha ? tagRef.object.sha : ''
  lines.push('tag sha: ' + tagSha.slice(0, 8) + '  local HEAD: ' + localHead.slice(0, 8))
  if (tagSha !== localHead) failures.push('tag ' + tagSha.slice(0, 8) + ' does not point at local HEAD ' + localHead.slice(0, 8))

  const runs = await get('/actions/runs?per_page=10')
  const releaseRun = (runs.workflow_runs || []).find((r) => r.name === 'Release' && r.head_sha === localHead)
  if (!releaseRun) failures.push('no Release workflow run found for ' + localHead.slice(0, 8))
  else {
    lines.push('Release run: status=' + releaseRun.status + ' conclusion=' + releaseRun.conclusion)
    if (releaseRun.conclusion !== 'success') failures.push('Release run conclusion is ' + releaseRun.conclusion)
  }
} catch (error) {
  failures.push('lookup failed: ' + error.message)
}

for (const line of lines) console.log(line)
if (failures.length) {
  for (const f of failures) console.log('FAIL: ' + f)
  process.exit(1)
}
console.log('OK: ' + TAG + ' is published, tag points at HEAD, Release workflow succeeded')
