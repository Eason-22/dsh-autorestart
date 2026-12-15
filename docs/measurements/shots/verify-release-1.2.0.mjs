// 核验某一版是否真的发出去了：只认 GitHub 上的既成事实，不看任何自述。
// 通过条件（同时成立就 exit 0）：
//   ① releases/tags/<TAG> 存在、且 prerelease=false
//   ② 该 tag 指向的那个提交，确实在远端主线里（发布之后再加的文档提交不影响判断）
//   ③ 那个提交上的 Release 流水结论 success —— 它绿了才代表 npm 发出去了
// 用法：node plugins/dsh-autorestart/docs/measurements/shots/verify-release-1.2.0.mjs [tag]
import https from 'node:https'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const OWNER = 'Eason-22'
const REPO = 'dsh-autorestart'
const TAG = process.argv[2] || 'v1.2.0'
const MAIN = 'main'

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
  if (release.draft === true) failures.push('release is still a draft')
  lines.push('release: tag=' + release.tag_name + ' prerelease=' + release.prerelease + ' published=' + release.published_at)

  const tagRef = await get('/git/refs/tags/' + TAG)
  let tagSha = tagRef && tagRef.object && tagRef.object.sha ? tagRef.object.sha : ''
  if (tagRef && tagRef.object && tagRef.object.type === 'tag') {
    const annotated = await get('/git/tags/' + tagSha)
    tagSha = annotated && annotated.object ? annotated.object.sha : tagSha
  }
  lines.push('tag points at: ' + tagSha.slice(0, 8))

  const remoteMain = execSync('git ls-remote origin refs/heads/' + MAIN, { cwd: repoRoot }).toString().trim().split(/\s+/)[0] || ''
  lines.push('remote ' + MAIN + ': ' + remoteMain.slice(0, 8))

  if (!tagSha) failures.push('tag ' + TAG + ' does not exist on the remote')
  else {
    const ancestor = execSync('git merge-base --is-ancestor ' + tagSha + ' ' + remoteMain + ' && echo yes || echo no', {
      cwd: repoRoot,
    })
      .toString()
      .trim()
    lines.push('tag commit is on remote ' + MAIN + ': ' + ancestor)
    if (ancestor !== 'yes') failures.push('tag commit ' + tagSha.slice(0, 8) + ' is not in remote ' + MAIN)
  }

  const ciRun = ((await get('/actions/runs?per_page=30')).workflow_runs || []).find((r) => r.name === 'CI' && r.head_sha === tagSha)
  if (!ciRun) failures.push('no CI workflow run found for tag commit ' + tagSha.slice(0, 8))
  else {
    lines.push('CI run: status=' + ciRun.status + ' conclusion=' + ciRun.conclusion)
    if (ciRun.conclusion !== 'success') failures.push('CI run conclusion is ' + ciRun.conclusion)
  }
  const runs = await get('/actions/runs?per_page=30')
  const releaseRun = (runs.workflow_runs || []).find((r) => r.name === 'Release' && r.head_sha === tagSha)
  if (!releaseRun) failures.push('no Release workflow run found for tag commit ' + tagSha.slice(0, 8))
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
console.log('OK: ' + TAG + ' is published, its commit is on ' + MAIN + ', and the Release workflow succeeded')
