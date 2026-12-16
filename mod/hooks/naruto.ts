import { load, readLock, readyConfig, save, say } from './telegram'
import type { Io } from './telegram'
import { SERIA, TITLES } from './naruto-data'
import { ldbText } from './leveldb'

// Каждый день в 19:00 МСК лидер пишет в группу, на какой серии «Наруто» владелец.
// Источник — localStorage плеера kodik в Я.Браузере (Profile 1): ключ seria-progress = {id серии: {p: секунда}}.
// Журнал *.log читаем как текст (в нём последняя запись — самая новая), таблицы *.ldb распаковываем (leveldb.ts),
// в таблице первая версия ключа — самая новая. Если ничего не нашли — последняя известная серия из naruto.json.
const TG = 'team-status/tg'
const STATE = `${TG}/naruto.json`
const HOUR = 19 // МСК
const MSK = 3 * 3600_000
const day = (t: number) => new Date(t + MSK).toISOString().slice(0, 10)
type State = { last?: string; asked?: boolean; retryAt?: number; seen?: { n: number; p: number } }

const lsDir = (io: Io) => io.dir.replace(/\/\.claude$/, '') + '/AppData/Local/Yandex/YandexBrowser/User Data/Profile 1/Local Storage/leveldb'

// Самая свежая запись seria-progress: сначала журнал *.log, потом таблицы от новых к старым.
export function lastSeria(files: { name: string; text: string }[]): { n: number; p: number } | null {
  const log = (n: string) => (n.endsWith('.log') ? 1 : 0)
  for (const f of [...files].sort((a, b) => log(b.name) - log(a.name) || b.name.localeCompare(a.name))) {
    const all = [...f.text.matchAll(/seria-progress[^{]{0,12}(\{"\d+":\{"p":\d+\}(?:,"\d+":\{"p":\d+\})*\})/g)]
    if (!all.length) continue
    const d = JSON.parse(all[log(f.name) ? all.length - 1 : 0]![1]!) as Record<string, { p: number }>
    const eps = Object.entries(d).flatMap(([id, v]) => (SERIA[id] ? [{ n: SERIA[id]!, p: v.p }] : []))
    if (eps.length) return eps.reduce((a, b) => (b.n > a.n ? b : a)) // текущая — самая дальняя серия
  }
  return null
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
export const report = (e: { n: number; p: number }) => `Наруто: серия ${e.n} «${TITLES[e.n] ?? '?'}», остановка на ${mmss(e.p)}.`

export async function askNaruto(io: Io): Promise<string> {
  await save(io, STATE, { ...(await load<State>(io, STATE, {})), asked: true, retryAt: undefined })
  return 'Отчёт по «Наруто» уйдёт в группу в течение пары минут.'
}

export async function narutoPoll(io: Io, sid: string): Promise<string> {
  const now = io.now()
  const s = await load<State>(io, STATE, {})
  if (!s.asked && (s.last === day(now) || new Date(now + MSK).getUTCHours() < HOUR)) return ''
  if (now < (s.retryAt ?? 0) || (await readLock(io))?.sid !== sid) return ''
  const cfg = await readyConfig(io)
  const dir = lsDir(io)
  const names = (await io.list(dir)).map(e => e.name).filter(n => /\.(log|ldb)$/.test(n))
  const content = async (name: string) =>
    name.endsWith('.ldb') && io.bytes ? ldbText(await io.bytes(`${dir}/${name}`)) : io.read(`${dir}/${name}`)
  const files = await Promise.all(names.map(async name => ({ name, text: await content(name).catch(() => '') })))
  const e = lastSeria(files) ?? s.seen
  const text = e ? report(e) : 'Наруто: не нашёл прогресс в браузере.'
  try {
    await say(io, cfg, text)
  } catch (err) {
    await save(io, STATE, { ...s, retryAt: now + 600_000 })
    throw err
  }
  await save(io, STATE, { last: s.asked ? s.last : day(now), seen: e ?? undefined }) // запрос по команде не отменяет вечерний отчёт
  return text
}
