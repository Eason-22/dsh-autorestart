// 收尾：只关我这一轮开的浏览器空间，不碰别人的。
const spaces = await listTaskSpaces()
for (const s of spaces.filter((x) => /verify dsh-autorestart/.test(String(x.name)))) {
  const t = await taskSpace(s.id)
  console.log(await t.finish({ keep: [] }))
}
const left = await listTaskSpaces()
console.log('=== 剩下的空间 ===')
console.log(left.map((s) => s.id + ':' + s.name).join('\n') || '(空)')
