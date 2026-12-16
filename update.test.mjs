import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { update } from './update.mjs'

Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' })
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()

// origin, живая папка и «папка Кати»; push — новый коммит в origin с тестом, который проходит или нет (и, если надо, делает ещё что-то)
function setup(t, { restart = async () => {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-upd-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  git(root, 'init', '--bare', '-b', 'main', 'origin')
  git(root, 'clone', '-q', 'origin', 'live')
  git(root, 'clone', '-q', 'origin', 'dev')
  const live = join(root, 'live')
  const dev = join(root, 'dev')
  const push = (pass, { extra = '', files = {} } = {}) => {
    writeFileSync(join(dev, 'x.test.mjs'), `import { test } from 'node:test'\nimport { writeFileSync } from 'node:fs'\ntest('x', () => { ${extra}; if (!${pass}) throw new Error('красный') })\n// ${Math.random()}\n`)
    writeFileSync(join(dev, 'package.json'), '{"scripts":{"test":"node --test x.test.mjs"}}')
    writeFileSync(join(dev, '.gitignore'), 'data/\nconfig.json\n')
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dev, f), text)
    git(dev, 'add', '-A', '-f')
    git(dev, 'commit', '-qm', 'c')
    git(dev, 'push', '-q', 'origin', 'HEAD:main')
    return git(dev, 'rev-parse', 'HEAD')
  }
  push(true)
  git(live, 'pull', '-q', 'origin', 'main')
  const calls = { restarts: 0, said: [] }
  const opts = { dir: live, wait: 0, doRestart: async () => { calls.restarts++; await restart() }, alive: async () => true, say: async (_d, sha, ok) => void calls.said.push([sha, ok]) }
  const state = () => JSON.parse(readFileSync(join(live, 'data', 'update.json'), 'utf8'))
  const logText = () => readFileSync(join(live, 'data', 'update.log'), 'utf8')
  return { live, push, calls, state, logText, run: () => update(opts), head: () => git(live, 'rev-parse', 'HEAD') }
}

test('update: зелёный коммит ставится и бот перезапускается', async t => {
  const s = setup(t)
  const sha = s.push(true)
  await s.run()
  assert.equal(s.head(), sha)
  assert.equal(s.calls.restarts, 1)
  assert.deepEqual(s.calls.said, [[sha, true]])
  assert.equal(s.state().pending, null)
  await s.run() // нового нет: тихо
  assert.equal(s.calls.restarts, 1)
})

test('update: красный коммит не ставится и не гоняется повторно, первая упавшая проверка в журнале', async t => {
  const s = setup(t)
  const before = s.head()
  const sha = s.push(false)
  await s.run()
  await s.run()
  assert.equal(s.head(), before)
  assert.equal(s.calls.restarts, 0)
  assert.deepEqual(s.calls.said, [[sha, false]])
  assert.match(s.logText(), /тесты красные\. .*x/)
})

test('update: грязная живая папка не тронута, причина пишется один раз', async t => {
  const s = setup(t)
  const before = s.head()
  s.push(true)
  writeFileSync(join(s.live, 'mine.txt'), 'правка')
  await s.run()
  await s.run()
  assert.equal(s.head(), before)
  assert.equal(s.calls.restarts, 0)
  assert.equal(s.logText().trim().split('\n').length, 1)
})

test('update: правка началась, пока шли тесты, — не сливаем, следующий коммит доходит', async t => {
  const s = setup(t)
  const before = s.head()
  s.push(true, { extra: `writeFileSync(${JSON.stringify(join(s.live, 'mine.txt'))}, 'правка')` })
  await s.run()
  assert.equal(s.head(), before)
  assert.equal(s.calls.restarts, 0)
  assert.deepEqual(s.calls.said, [])
  rmSync(join(s.live, 'mine.txt'))
  const sha = s.push(true)
  await s.run()
  assert.equal(s.head(), sha)
})

test('update: закоммиченный config.json не затирает живой', async t => {
  const s = setup(t)
  const before = s.head()
  writeFileSync(join(s.live, 'config.json'), 'живой')
  const sha = s.push(true, { files: { 'config.json': 'чужой' } })
  await s.run()
  await s.run()
  assert.equal(s.head(), before)
  assert.equal(readFileSync(join(s.live, 'config.json'), 'utf8'), 'живой')
  assert.equal(s.calls.restarts, 0)
  assert.deepEqual(s.calls.said, [[sha, false]])
})

test('update: перезапуск падает и при обновлении, и при откате — откат, плохой sha, без повторов', async t => {
  const s = setup(t, { restart: async () => { throw new Error('нет доступа') } })
  const before = s.head()
  const sha = s.push(true)
  await s.run()
  assert.equal(s.head(), before)
  assert.deepEqual(s.state().bad, [sha])
  assert.equal(s.state().pending, null)
  assert.deepEqual(s.calls.said, [[sha, false]])
  const restarts = s.calls.restarts
  await s.run()
  assert.equal(s.calls.restarts, restarts)
  assert.match(s.logText(), /нет доступа/)
})

test('update: прерванное после merge обновление завершается следующим запуском', async t => {
  const s = setup(t)
  const from = s.head()
  const sha = s.push(true)
  git(s.live, 'pull', '-q', '--ff-only', 'origin', 'main') // как будто merge прошёл, а дальше процесс умер
  mkdirSync(join(s.live, 'data'), { recursive: true })
  writeFileSync(join(s.live, 'data', 'update.json'), JSON.stringify({ bad: [], note: '', pending: { from, sha } }))
  await s.run()
  assert.equal(s.calls.restarts, 1)
  assert.deepEqual(s.calls.said, [[sha, true]])
  assert.equal(s.state().pending, null)
})

test('update: битый package.json — красный коммит, а не проверка каждые 5 минут', async t => {
  const s = setup(t)
  const before = s.head()
  const sha = s.push(true, { files: { 'package.json': '{ oops' } })
  await s.run()
  await s.run()
  assert.equal(s.head(), before)
  assert.deepEqual(s.calls.said, [[sha, false]])
})
