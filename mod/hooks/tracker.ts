import type { TgConfig, TgTracker } from '../types'
import { BAD_CHARS, FILES, FILES_ERR, FILE_MAX, load, readLock, readToken, readyConfig, save, say } from './telegram'
import type { Io } from './telegram'

// Яндекс Трекер: пингуем владельца о задачах, которые назначил на него кто-то другой. Токен Telegram подставляет программа ботов (kurama.mjs, forTora): сообщения уходят от Тобирамы.
// Команды владельца по этим сообщениям (статус, дедлайн, комментарий) исполняет Тобирама сам, у него инструменты tracker_*.
// Лента доски (необязательный boardId в team-tracker.json): раз в опрос ищем задачи доски и пишем в группу о новых;
// tracker.json хранит board {id, keys}: номер доски и ключи задач, которые были на ней в прошлый опрос.
// Токен Трекера лежит в team-tracker.json и не выходит за пределы req() и attachments(); в ошибках — только статус, без URL и заголовков.

// telegram.ts и tracker.ts импортируют друг друга: TG оттуда на верхнем уровне ещё не определён, поэтому путь свой
const TG = 'team-status/tg'
const CFG_FILE = 'team-tracker.json'
const STATE = `${TG}/tracker.json` // подпапка tg: панель читает все *.json прямо в team-status
const ERR_FILE = `${TG}/tracker-error.json` // последняя ошибка опроса
const BASE = 'https://api.tracker.yandex.net/v3'
const POLL_MS = 5 * 60_000
const ERR_MS = 3600_000
const DAY_MS = 86400_000 // с какого времени смотреть задачи при первом запуске
const DESC_MAX = 1500
const KEY = /^[A-Z][A-Z0-9]+-\d+$/
const NO_CFG = 'NO_CFG'
const BOARD_ERR = 'Трекер: лента доски не работает,'
// ГГГГ-ММ-ДД[...] → ДД.ММ.ГГГГ, всё остальное — «не задан»
const ru = (d: unknown) => (/^\d{4}-\d{2}-\d{2}/.test(String(d)) ? String(d).slice(0, 10).split('-').reverse().join('.') : 'не задан')

// badBoard: boardId в файле есть, но не целое > 0 (для /team-tracker: отличить «не задан» от «негодный»)
type Cfg = { token: string; orgId: string; cloud?: boolean; boardId?: number; badBoard: boolean }

async function readCfg(io: Io): Promise<Cfg> {
  let c: any
  try {
    c = JSON.parse(await io.read(`${io.dir}/${CFG_FILE}`))
  } catch {
    throw new Error(NO_CFG)
  }
  if (typeof c?.token !== 'string' || !c.token || !c.orgId) throw new Error(NO_CFG)
  // значения идут в конфиг curl (-K) без экранирования
  if (BAD_CHARS.test(c.token + c.orgId)) throw new Error('Трекер: в team-tracker.json в token или orgId есть кавычка, обратная косая черта или перенос строки')
  // boardId идёт в URL, поэтому только целое > 0: «../x» и 0 считаются незаданными
  const boardId = Number.isInteger(c.boardId) && c.boardId > 0 ? (c.boardId as number) : undefined
  const badBoard = !boardId && c.boardId !== undefined && c.boardId !== null
  return { token: c.token, orgId: String(c.orgId), cloud: c.cloud === true, boardId, badBoard }
}
const headers = (c: Cfg) => ({
  'content-type': 'application/json',
  Authorization: `OAuth ${c.token}`,
  [c.cloud ? 'X-Cloud-Org-ID' : 'X-Org-ID']: c.orgId,
})

async function req(io: Io, method: string, path: string, body?: object): Promise<any> {
  const c = await readCfg(io)
  let res
  try {
    res = await io.fetch(BASE + path, { method, headers: headers(c), ...(body ? { body: JSON.stringify(body) } : {}) })
  } catch {
    throw new Error('Трекер: нет связи')
  }
  if (!res.ok) throw new Error(`Трекер: ошибка ${res.status}`)
  try {
    return JSON.parse(res.text)
  } catch {
    return null
  }
}

// Файл мог быть пуст, без pings, с null или числом вместо объекта и с мусором в since: дефолты доливаются, негодное сбрасывается.
// Файл, который не разбирается, бросает ошибку с его именем (затирать нечитаемое нельзя).
async function state(io: Io): Promise<TgTracker> {
  const raw: any = await load<unknown>(io, STATE, {})
  const t: TgTracker = { ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) }
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
  t.seen = obj(t.seen) as TgTracker['seen']
  t.pings = obj(t.pings) as TgTracker['pings']
  // два старых формата board (словарь ключей без id и {id, since}) и мусор сбрасываются: для ленты это первый проход, то есть тихий
  const b: any = t.board
  if (!(b && Number.isInteger(b.id) && Array.isArray(b.keys) && b.keys.every((k: unknown) => typeof k === 'string'))) delete t.board
  if (t.since !== undefined && (typeof t.since !== 'string' || Number.isNaN(Date.parse(t.since)))) delete t.since
  return t
}
// ponytail: о битом tracker.json сообщаем из памяти процесса (в самом файле отметку не сохранить): после перезапуска повторим
let corruptAt = 0
// все возможные id владельца в ответе /myself
const ownIds = (me: any) => new Set([me?.id, me?.uid, me?.trackerUid, me?.passportUid, me?.cloudUid].filter(Boolean).map(String))
const ms = (s?: string) => Date.parse(s ?? '') || 0

// без @: чужие названия и описания не должны отмечать людей
const clean = (s: unknown) => String(s ?? '').replace(/(?<![\p{L}\p{N}_])@/gu, '') // почту user@mail.ru не трогаем: упоминанием @ становится, только если перед ним не буква, цифра и не _

// Один запрос выбора для опроса и для /team-tracker: ошибка формата даты видна в обоих.
// Трекер принимает только «ГГГГ-ММ-ДД ЧЧ:мм:сс» (ISO с T и Z даёт 422).
// ponytail: время UTC, а Трекер, видимо, читает его в поясе пользователя (МСК): окно сдвигается на 3 часа назад, то есть шире, дубли отсекает seen.
const pollQuery = (since: string) => ({ query: `Assignee: me() Updated: >= "${new Date(since).toISOString().slice(0, 19).replace('T', ' ')}"`, order: '+updated' })

// ---- опрос

// ponytail: опрос раз в 5 минут вместо вебхуков; seen не чистится (по строке на задачу — годы до мегабайта);
// выдача поиска — первая страница (50 задач): если за один опрос назначений больше 50, хвост молча уходит в seen без пинга.
export async function trackerPoll(io: Io, sid: string): Promise<void> {
  const now = io.now()
  if ((await readLock(io))?.sid !== sid) return
  let boardId: number | undefined
  try {
    boardId = (await readCfg(io)).boardId
  } catch {
    return // конфига нет или он негодный — молчим (причину покажет /team-tracker)
  }
  let t: TgTracker
  try {
    t = await state(io)
  } catch {
    if (now - corruptAt > ERR_MS) {
      corruptAt = now
      const cfg = await readyConfig(io).catch(() => null)
      // постоянный текст: сообщение ошибки несёт путь с именем пользователя, а группу читают все
      if (cfg) await say(io, cfg, 'Трекер: tracker.json повреждён, исправь или удали его').catch(() => {})
    }
    return
  }
  if (now < (t.nextAt ?? 0)) return
  t.nextAt = now + POLL_MS
  t.since ??= new Date(now - DAY_MS).toISOString()
  const from = ms(t.since) // пингуем назначения не раньше since прошлого опроса: более старые просто записываются в seen
  await save(io, STATE, t)
  const cfg = await readyConfig(io).catch(() => null)
  if (!cfg) return
  try {
    // в облачных организациях у пользователя несколько id, в changelog может быть любой из них
    const mine = ownIds(await req(io, 'GET', '/myself'))
    const issues: any[] = (await req(io, 'POST', '/issues/_search', pollQuery(t.since))) ?? []
    let since = from
    for (const issue of issues) {
      const key = String(issue.key)
      if (!KEY.test(key)) continue
      since = Math.max(since, ms(issue.updatedAt))
      const log: any[] = (await req(io, 'GET', `/issues/${key}/changelog?field=assignee`)) ?? []
      const last = log
        .filter(r => r.fields?.some((f: any) => mine.has(String(f.to?.id))))
        .sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt))[0]
      // задачу, созданную сразу с исполнителем-владельцем, в changelog исполнителя может не быть: смотрим на автора и createdAt
      const at: string | undefined = last ? last.updatedAt : issue.createdAt
      const by = last ? last.updatedBy : issue.createdBy
      if (!at || t.seen[key] === at) continue
      t.seen[key] = at
      if (ms(at) >= from && !mine.has(String(by?.id))) await ping(io, cfg, t, issue, by?.display)
      await save(io, STATE, t)
    }
    if (since > ms(t.since)) t.since = new Date(since).toISOString()
    await save(io, STATE, t)
    if (boardId) await boardFeed(io, cfg, t, boardId)
  } catch (err) {
    const msg = err instanceof Error ? err.message : ''
    // любая ошибка, и не Трекера (например, Telegram на пинге), иначе опрос молча повторяется каждые 5 минут
    await save(io, ERR_FILE, { ts: now, msg: msg.slice(0, 300) }).catch(() => {})
    // не чаще раза в час, текст по виду ошибки
    const auth = /ошибка 40[13]$/.test(msg)
    if (msg.startsWith('Трекер:') && now - (t.errAt ?? 0) > ERR_MS) {
      t.errAt = now
      await save(io, STATE, t)
      // ошибка ленты доски уже названа доской (boardFeed), токен тут ни при чём даже на 403
      const text = msg.startsWith(BOARD_ERR) ? msg : auth ? 'Трекер: токен не работает, проверь team-tracker.json' : `Трекер: опрос не работает, ${msg.slice('Трекер: '.length)}`
      await say(io, cfg, text).catch(() => {})
    }
    throw err
  }
}

// Лента новых задач доски: «новая» значит добавленная на доску (в том числе старая, которую туда перенесло
// автодобавление), а не созданная, поэтому смотрим на состав доски, а не на даты: board.keys — все ключи, что когда-либо были на ней.
// Нет board или он от другой доски (в том числе старый формат {id, since}) — первый проход: запоминаем состав и молчим.
async function boardFeed(io: Io, cfg: TgConfig, t: TgTracker, boardId: number): Promise<void> {
  let name: string, issues: any[]
  try {
    ;({ name, issues } = await boardIssues(io, boardId))
  } catch (err) {
    const msg = err instanceof Error ? err.message : ''
    throw msg.startsWith('Трекер: ') ? new Error(`${BOARD_ERR} ${msg.slice('Трекер: '.length)}`) : err
  }
  const onBoard = new Set(issues.map(i => String(i.key)))
  if (t.board?.id !== boardId) {
    t.board = { id: boardId, keys: [...onBoard] }
    await save(io, STATE, t)
    return
  }
  const was = new Set(t.board.keys)
  // ушедшие с доски не забываем: Трекер иногда отдаёт неполный список, и вернувшиеся старые задачи сыпались в чат пачкой (19.11)
  for (const i of issues.filter(i => !was.has(String(i.key)))) {
    await say(
      io,
      cfg,
      [
        `Новая задача на доске «${clean(name)}»: ${i.key} — ${clean(i.summary)}`,
        `Исполнитель: ${clean(i.assignee?.display) || 'не назначен'}`,
        `Дедлайн: ${ru(i.deadline)}`,
        `https://tracker.yandex.ru/${i.key}`,
      ].join('\n'),
    )
    t.board.keys.push(i.key)
    await save(io, STATE, t) // после каждого сообщения: обрыв посередине не даст повторов
  }
  await save(io, STATE, t) // состав без ушедших, если новых не было
}

// Доска и все её задачи. У доски часто нет ни filter, ни query: задачи попадают правилами автодобавления,
// поэтому ищем по самой доске (Boards:), а GET /boards нужен только ради названия.
// Полный список обязателен: по неполному ушедшие «вернулись бы» ложными новыми, поэтому ошибка любой страницы бросается наверх.
// ponytail: потолок 20 страниц по 100 (2000 задач), больше — ошибка, а не молча обрезанный список; поднять потолок, когда доска вырастет.
// ponytail: задача, снятая с доски во время листания, сдвигает страницы и может не попасть в список, а на следующем опросе вернуться ложной «новой»; не чиним, редкая гонка раз в 5 минут.
const PER_PAGE = 100
const MAX_PAGES = 20
async function boardIssues(io: Io, boardId: number): Promise<{ name: string; issues: any[] }> {
  const b = await req(io, 'GET', `/boards/${boardId}`)
  const issues: any[] = []
  for (let page = 1; ; page++) {
    const list: any[] = (await req(io, 'POST', `/issues/_search?perPage=${PER_PAGE}&page=${page}`, { query: `Boards: ${boardId} "Sort by": Created ASC` })) ?? []
    // страница за потолком нужна, чтобы отличить ровно 2000 задач (она пуста) от большего числа
    if (page > MAX_PAGES && list.length) throw new Error(`Трекер: на доске больше ${MAX_PAGES * PER_PAGE} задач`)
    issues.push(...list.filter(i => KEY.test(String(i?.key))))
    if (list.length < PER_PAGE) break
  }
  // задача на стыке страниц может прийти дважды: один ключ — одно сообщение
  return { name: String(b?.name ?? 'без названия'), issues: [...new Map(issues.map(i => [String(i.key), i])).values()] }
}

async function ping(io: Io, cfg: TgConfig, t: TgTracker, issue: any, by?: string) {
  const key = String(issue.key)
  const me = cfg.users.me.username
  const text = [
    `${me ? `@${me} ` : ''}${key}: ${clean(issue.summary)}`,
    `Назначил: ${clean(by) || 'неизвестно'}`,
    `Статус: ${clean(issue.status?.display) || '?'}, дедлайн: ${ru(issue.deadline)}`,
    clean(issue.description).slice(0, DESC_MAX),
    'Ответь на это сообщение, если нужно сменить статус или дедлайн либо оставить комментарий.',
  ]
    .filter(Boolean)
    .join('\n')
  const sent = await say(io, cfg, text)
  await save(io, STATE, t) // до вложений: они грузятся долго, остановка посреди загрузки не должна дать второй пинг
  await attachments(io, cfg, key, sent.message_id)
}

// Вложения: до 20 МБ файлом, больше — ссылкой. Ошибка не валит пинг, она пишется в files-error.json.
// ponytail: файлы вложений копятся в tg/files, одинаковые имена перезаписываются; чистить руками.
async function attachments(io: Io, cfg: TgConfig, key: string, replyTo: number) {
  const fail = (why: string) => save(io, FILES_ERR, { key, ts: io.now(), why }).catch(() => {})
  try {
    const list: any[] = (await req(io, 'GET', `/issues/${key}/attachments`)) ?? []
    const c = await readCfg(io)
    const tg = await readToken(io)
    for (const a of list) {
      const name = String(a.name || 'file')
      const size = Number(a.size) || 0
      if (!/^\d+$/.test(String(a.id))) continue
      if (size > FILE_MAX) {
        await say(io, cfg, `Вложение ${clean(name)} (${Math.ceil(size / 1048576)} МБ) больше 20 МБ, открой в Трекере: https://tracker.yandex.ru/${key}`, replyTo).catch(() => null)
        continue
      }
      if (!io.download || !io.upload) return void (await fail('нет io.download или io.upload'))
      const dest = `${io.dir}/${FILES}/${key}-${name.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-80)}`
      const scrub = (s: string) => s.split(c.token).join('***').split(tg).join('***').slice(0, 300)
      let why = await io.download(`${BASE}/issues/${key}/attachments/${a.id}/${encodeURIComponent(name)}`, dest, headers(c))
      if (!why) {
        why = await io.upload(`https://api.telegram.org/bot${tg}/sendDocument`, { chat_id: String(cfg.chatId), reply_to_message_id: String(replyTo), caption: key }, dest) // по подписи Тобирама узнаёт задачу, когда ответят на файл
      }
      if (why) await fail(`curl: ${scrub(why)}`)
    }
  } catch (err) {
    await fail(err instanceof Error ? err.message : 'ошибка')
  }
}

// ---- /team-tracker: проверка связи

export async function trackerCheck(io: Io): Promise<string> {
  try {
    const me = await req(io, 'GET', '/myself')
    // тот же запрос, что в опросе: если Трекер его не принимает, ошибка видна здесь
    const since = (await state(io)).since ?? new Date(io.now() - DAY_MS).toISOString()
    const polled: any[] = (await req(io, 'POST', '/issues/_search', pollQuery(since))) ?? []
    const mine: any[] = (await req(io, 'POST', '/issues/_search', { query: 'Assignee: me()' })) ?? []
    const cfg = await readCfg(io)
    let boardLine = 'Доска не задана: boardId в team-tracker.json'
    if (cfg.badBoard) boardLine = 'boardId должен быть целым числом больше 0'
    else if (cfg.boardId) {
      // сбой доски не роняет проверку: логин и поиск назначений уже показаны
      try {
        const board = await boardIssues(io, cfg.boardId)
        boardLine = `Доска «${board.name}»: задач на доске ${board.issues.length}.`
      } catch (err) {
        boardLine = `Доска ${cfg.boardId}: ${err instanceof Error ? err.message.replace(/^Трекер: /, '') : 'ошибка'}`
      }
    }
    const out = [
      `Трекер на связи: ${me.login} (uid ${me.uid ?? me.passportUid ?? me.trackerUid ?? 'нет'}, cloudUid ${me.cloudUid ?? 'нет'}).`,
      `Запрос опроса прошёл, обновлённых задач на мне с ${since}: ${polled.length}.`,
      `Задач на мне: ${mine.length}${mine.length >= 50 ? '+' : ''}.`,
      boardLine,
    ]
    if (mine[0]) {
      if ('deadline' in mine[0]) out.push('Поле deadline у первой задачи есть.')
      else {
        const f: any[] = (await req(io, 'GET', '/fields')) ?? []
        out.push(`У первой задачи нет поля deadline.\nПоля с «дедлайн» в названии: ${f.filter(x => /дедлайн/i.test(String(x.display ?? x.name))).map(x => `${x.id} (${x.display ?? x.name})`).join(', ') || 'не нашёл'}`)
      }
    }
    return out.join('\n')
  } catch (err) {
    if (err instanceof Error && err.message === NO_CFG)
      return `Трекер не настроен.\nНужен файл ${io.dir}/${CFG_FILE} с содержимым:\n{"token": "<OAuth-токен>", "orgId": "<id организации>", "cloud": true, "boardId": <номер доски, необязательно>}\ncloud: true для Yandex Cloud Organization, false для Яндекс 360.`
    throw err
  }
}
