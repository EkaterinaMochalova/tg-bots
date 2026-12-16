// Автообновление: раз в 5 минут (задача TgBotsUpdate) берёт новый коммит origin/main, гоняет тесты во временном
// worktree и, если они зелёные, переключает живую папку (ff-only) и перезапускает ботов. Красный коммит запоминает и не повторяет.
import { execFile } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const sleep = ms => new Promise(r => setTimeout(r, ms))
const msg = e => String(e.message).split('\n')[0].slice(0, 200)
// без оболочки и без подстановки текста; у всего есть таймаут; NODE_TEST_CONTEXT убираем, иначе вложенный node --test примет себя за подпроцесс
const run = (cmd, args, { env, ...opts } = {}) => {
  const e = { ...(env ?? process.env), GIT_TERMINAL_PROMPT: '0' }
  delete e.NODE_TEST_CONTEXT
  return exec(cmd, args, { windowsHide: true, timeout: 60_000, maxBuffer: 64 << 20, env: e, ...opts }).then(r => r.stdout.trim())
}
const ps = (script, dir) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, TG_DIR: dir } })

// Только node с bots.mjs этой папки (не node --check и не чужие): конец командной строки — \bots.mjs".
export const botPids = async dir => (await ps("Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match ('(?i)' + [regex]::Escape($env:TG_DIR + '\\bots.mjs') + '\"?\\s*$') } | ForEach-Object { $_.ProcessId }", dir)).split(/\s+/).filter(Boolean).map(Number)
const isAlive = async dir => (await botPids(dir)).length > 0

// Stop-ScheduledTask сам node не убивает: завершаем его по PID, потом запускаем задачу заново.
async function restart(dir) {
  await ps('Stop-ScheduledTask TgBots', dir).catch(() => {})
  for (const pid of await botPids(dir)) {
    try {
      process.kill(pid)
    } catch (e) {
      if (e.code !== 'ESRCH') throw e
    }
  }
  for (let i = 0; i < 20 && (await botPids(dir)).length; i++) await sleep(500)
  await ps('Start-ScheduledTask TgBots', dir)
}

// Статус коммита виден Кате на GitHub. gh нет или он не вошёл — обновление всё равно идёт.
const notify = (dir, sha, ok, text) => run('gh', ['api', `repos/{owner}/{repo}/statuses/${sha}`, '-f', `state=${ok ? 'success' : 'failure'}`, '-f', 'context=tg-bots', '-f', `description=${text}`], { cwd: dir, timeout: 30_000 }).catch(() => {})

export async function update({ dir = HERE, doRestart = restart, alive = isAlive, say = notify, wait = 20_000, timeout = 300_000 } = {}) {
  mkdirSync(join(dir, 'data'), { recursive: true })
  const stateFile = join(dir, 'data', 'update.json')
  let state = { bad: [], note: '', pending: null }
  try {
    state = { ...state, ...JSON.parse(readFileSync(stateFile, 'utf8')) }
  } catch {}
  const save = () => writeFileSync(stateFile, JSON.stringify(state))
  const log = line => appendFileSync(join(dir, 'data', 'update.log'), `${new Date().toISOString()} ${line}\n`)
  const note = text => { // одну и ту же причину пишем один раз
    if (text && text !== state.note) log(text)
    state.note = text
    save()
  }
  const git = (...args) => run('git', args, { cwd: dir })
  const yes = (...args) => git(...args).then(() => true, () => false)
  const where = async () => [await git('rev-parse', '--abbrev-ref', 'HEAD'), await git('rev-parse', 'HEAD')]
  // пусто, если живую папку можно трогать: main, HEAD на месте, нет правок
  const busy = async head => {
    const [branch, now] = await where()
    if (branch !== 'main') return 'живая папка не на main'
    if (now !== head) return 'HEAD в живой папке изменился'
    return (await git('status', '--porcelain')) ? 'в живой папке есть несохранённые изменения' : ''
  }
  const bad = (sha, text) => { // плохой sha записываем раньше всего остального
    if (!state.bad.includes(sha)) state.bad.push(sha)
    save()
    return say(dir, sha, false, text)
  }

  // Перезапуск после слияния, проверка, откат при неудаче. Сюда же попадает прерванное обновление (pending).
  async function settle({ from, sha }) {
    const done = () => { state.pending = null; save() }
    const [, head] = await where()
    if (head !== sha) {
      done()
      return log(`${sha.slice(0, 7)}: прерванное обновление не завершено (HEAD другой), проверка повторится`)
    }
    let ok = !state.bad.includes(sha)
    if (ok) {
      try {
        await doRestart(dir)
        await sleep(wait)
        ok = await alive(dir)
      } catch (e) {
        ok = false
        log(`${sha.slice(0, 7)}: перезапуск не удался: ${msg(e)}`)
      }
    }
    if (ok) {
      done()
      log(`${sha.slice(0, 7)}: обновлено, боты работают`)
      return say(dir, sha, true, 'Тесты зелёные, боты обновлены')
    }
    if (!state.bad.includes(sha)) { state.bad.push(sha); save() }
    const [branch, now] = await where()
    if (branch !== 'main' || now !== sha) {
      done()
      log(`${sha.slice(0, 7)}: боты не поднялись, откат пропущен: ветка или HEAD изменились`)
    } else {
      try {
        await git('reset', '--keep', from)
      } catch (e) {
        done()
        log(`${sha.slice(0, 7)}: боты не поднялись, откат отклонён git: ${msg(e)}`)
        return say(dir, sha, false, 'Боты не стартовали, откат не удался')
      }
      done() // до перезапуска: повторный сбой не должен крутиться каждые 5 минут
      log(`${sha.slice(0, 7)}: боты не поднялись, откат на ${from.slice(0, 7)}`)
      await doRestart(dir).catch(e => log(`перезапуск после отката не удался: ${msg(e)}`))
    }
    return say(dir, sha, false, 'Боты не стартовали, версия помечена плохой')
  }

  // true — тесты зелёные, false — красные, null — проверку не удалось подготовить (sha плохим не считаем)
  async function check(sha) {
    const root = mkdtempSync(join(tmpdir(), 'tg-bots-'))
    const wt = join(root, 'wt')
    const home = join(root, 'home') // пустая домашняя папка: тесты не должны зависеть от ~/.claude
    mkdirSync(home)
    const env = { USERPROFILE: home, HOME: home, APPDATA: home, LOCALAPPDATA: home }
    for (const k of ['PATH', 'PATHEXT', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP']) if (process.env[k]) env[k] = process.env[k]
    try {
      await git('worktree', 'add', '--detach', wt, sha)
      try {
        const args = JSON.parse(readFileSync(join(wt, 'package.json'), 'utf8')).scripts.test.split(' ').slice(1) // тот же список файлов, что в npm test
        await run(process.execPath, ['--test-isolation=none', ...args], { cwd: wt, timeout, env })
        return true
      } catch (e) {
        log(`${sha.slice(0, 7)}: тесты красные. ${/^\s*(?:✖|not ok).*$/m.exec(e.stdout ?? '')?.[0].trim().slice(0, 200) ?? msg(e)}`)
        return false
      }
    } catch (e) {
      log(`${sha.slice(0, 7)}: проверку не удалось подготовить: ${msg(e)}`)
      return null
    } finally {
      await git('worktree', 'remove', '--force', wt).catch(() => {})
      await git('worktree', 'prune').catch(() => {})
      try {
        rmSync(root, { recursive: true, force: true })
      } catch (e) {
        log(`не удалось убрать ${root}: ${msg(e)}`)
      }
    }
  }

  try {
    if (state.pending) return await settle(state.pending)
    await git('fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main')
    const sha = await git('rev-parse', 'refs/remotes/origin/main')
    const head = await git('rev-parse', 'HEAD')
    if (sha === head || (await yes('merge-base', '--is-ancestor', sha, 'HEAD')) || state.bad.includes(sha)) return
    const why = await busy(head)
    if (why) return note(`${why}: обновление пропущено`)
    if (!(await yes('merge-base', '--is-ancestor', 'HEAD', sha))) return note('история разошлась с origin/main: обновление пропущено')
    note('')
    if (await git('ls-tree', '--name-only', sha, 'config.json', 'data')) { // слияние затёрло бы живые файлы
      log(`${sha.slice(0, 7)}: в коммите есть config.json или data/, не ставим`)
      return bad(sha, 'В коммите есть config.json или data/, боты не обновлены')
    }
    const green = await check(sha)
    if (green === null) return
    if (!green) return bad(sha, 'Тесты красные, боты остались на прошлой версии')
    const late = await busy(head) // пока шли тесты, в живой папке могли начать правку
    if (late) return note(`${late}: обновление пропущено`)
    state.pending = { from: head, sha } // прервёмся после слияния — следующий запуск доведёт до конца
    save()
    try {
      await git('merge', '--ff-only', '--no-overwrite-ignore', sha)
    } catch (e) {
      state.pending = null
      log(`${sha.slice(0, 7)}: git отказал в слиянии: ${msg(e)}`)
      return bad(sha, 'git отказал в слиянии, боты не обновлены')
    }
    return await settle(state.pending)
  } catch (e) {
    note(`ошибка обновления: ${msg(e)}`)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await update()
