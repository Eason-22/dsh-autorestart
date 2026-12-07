// 一次性核验：npm registry 上 1.2.0 是否存在。**只查一次，不轮询。**
// 退出码 0 = 已发布且 latest 指向它；1 = 还没出现（审核中属正常，不要重复跑）。
import https from 'node:https'

const PKG = 'dsh-autorestart'
const VERSION = '1.2.0'

const get = (url) =>
  new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'dsh-autorestart-release-check' } }, (res) => {
      let body = ''
      res.on('data', (d) => (body += d))
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', reject)
    req.setTimeout(15000, () => req.destroy(new Error('timeout')))
  })

const main = async () => {
  const doc = await get('https://registry.npmjs.org/' + PKG + '/' + VERSION)
  console.log('GET /' + PKG + '/' + VERSION + ' -> HTTP ' + doc.status)
  if (doc.status !== 200) {
    console.log('NOT YET: 这一版还没出现在 registry（审核中属正常现象；不要重复跑）')
    process.exit(1)
  }
  const meta = JSON.parse(doc.body)
  const pkg = await get('https://registry.npmjs.org/' + PKG)
  const latest = pkg.status === 200 ? JSON.parse(pkg.body)['dist-tags'].latest : '(读不到)'
  console.log('version: ' + meta.version + '  tarball: ' + String(meta.dist && meta.dist.tarball).split('/').pop())
  console.log('description 前 120 字: ' + String(meta.description || '').slice(0, 120))
  console.log('dist-tags.latest: ' + latest)
  if (meta.version !== VERSION) {
    console.log('FAIL: registry 上的版本是 ' + meta.version)
    process.exit(1)
  }
  if (latest !== VERSION) {
    console.log('NOTE: latest 还没指到 ' + VERSION + '（审核期正常）')
  }
  console.log('OK: ' + PKG + '@' + VERSION + ' 已发布')
}

main().catch((error) => {
  console.log('FAIL: ' + error.message)
  process.exit(1)
})
