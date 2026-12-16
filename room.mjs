// Общий чат: что в нём сказано, кто кому отвечает и когда бот вставляет реплику сам.
import { called, namedKeys, PEOPLE, readJson, textOf, whoIs, writeJson } from './bots.mjs'

const LOG = 40 // столько последних сообщений помним и показываем модели
const RUN = 4 // столько реплик ботов подряд без людей, потом тишина
const CHANCE = 0.2 // вероятность реплики на сообщение, которое никому из ботов не адресовано
const GAP = 15 * 60_000 // между такими репликами
const WEIGHT = { izuna: 3 } // болтливее остальных во столько раз, у прочих 1
const MENTION = 0.4 // вероятность, что Тобирама или Изуна отзовётся, когда второй его упомянул, но не обратился
const PAIR = { // кто упомянул: кто отзывается и на какие слова
  izuna: ['tobirama', /(?<!\p{L})(?:тобирам\p{L}*|тор(?:[аыуе]|ой)|сенджу)(?!\p{L})/iu],
  tobirama: ['izuna', /(?<!\p{L})(?:изун\p{L}*|учих(?:[аиуе]|ой))(?!\p{L})/iu],
}
const FRESH = 10 * 60_000 // на старое (компьютер спал) без спроса не отвечаем

export function createRoom({ ids, file, log = () => {}, random = Math.random, now = Date.now, pause = ms => new Promise(r => setTimeout(r, ms)) }) {
  const bots = []
  const st = readJson(file, { log: [], butted: [] }) // butted — когда вставляли реплики сами
  const jobs = new Set()
  const start = p => {
    const j = p.catch(e => log(`чат: ${e.message}`)).finally(() => jobs.delete(j))
    jobs.add(j)
  }

  // false — уже видели: одно сообщение приходит каждому боту
  const add = (m, ok = '') => {
    if (st.log.some(x => x.id === m.message_id) || (st.log.length >= LOG && m.message_id < st.log[0].id)) return false
    st.log = [...st.log, { id: m.message_id, bot: !!m.from.is_bot, text: textOf(m, ids), named: ok }].sort((a, b) => a.id - b.id).slice(-LOG)
    writeJson(file, st)
    return true
  }
  const run = () => st.log.length - 1 - st.log.findLastIndex(x => !x.bot)

  // Бот обратился к ботам: первый ответ всегда, дальше всё реже
  const talk = (to, m) => {
    for (const b of to) {
      if (run() > RUN || random() >= 0.7 ** (run() - 1)) continue
      start(pause(3000 + random() * 7000).then(() => run() <= RUN && b.reply(m, null, 'bot')))
    }
  }

  const maybe = m => {
    const t = now()
    st.butted = st.butted.filter(x => t - x < GAP)
    if (st.butted.length || t - m.date * 1000 > FRESH || run() > RUN || random() >= CHANCE) return
    const free = bots.filter(b => b.id && b.id !== m.from.id).flatMap(b => Array(WEIGHT[b.name] ?? 1).fill(b))
    const b = free[Math.floor(random() * free.length)]
    if (!b) return
    st.butted.push(t) // место занимаем сразу, промолчит — вернём
    start(pause(10_000 + random() * 50_000).then(() => b.reply(m, null, 'butt')).then(said => {
      if (!said) st.butted = st.butted.filter(x => x !== t)
      writeJson(file, st)
    }))
  }

  const room = {
    text: () => st.log.map(x => x.text).join('\n\n'),
    named: () => st.log.map(x => x.named ?? '').join('\n'), // ключи, названные в разговоре (см. namedKeys в bots.mjs)
    ours: () => Object.fromEntries(bots.map(b => [b.name, b.id])),
    join: b => bots.push(b),
    // Сообщение из группы, от любого из ботов
    hear: m => {
      const who = whoIs(ids, m.from?.id)
      if (m.chat.id !== ids.chatId || bots.some(b => b.id === m.from?.id) || !(who || m.from?.is_bot) || !add(m, namedKeys(m, ids, room.ours()))) return
      const to = m.forward_origin ? [] : bots.filter(b => called(b, m))
      if (!who) talk(to, m)
      else for (const b of to) if (b.name !== 'kurama') start(b.reply(m, who)) // Кураму человеку отвечает kurama.mjs: там входящие и вопросы команды
      if (!to.length) maybe(m)
    },
    // Бот отправил своё: Telegram его остальным нашим не всегда показывает
    said: m => {
      const by = bots.find(b => b.id === m.from.id)?.name
      if (!add(m, by === 'tobirama' ? m.text : '')) return // свои слова Тобирамы (результаты поиска) тоже считаются названными
      const to = bots.filter(b => b.id !== m.from.id && called(b, m))
      talk(to, m)
      if (to.length) return
      const [name, words] = PAIR[by] ?? []
      const other = words?.test(m.text) && run() <= RUN && bots.find(b => b.name === name)
      if (other && random() < MENTION) start(pause(3000 + random() * 7000).then(() => run() <= RUN && other.reply(m, null, 'mention')))
      else maybe(m)
    },
    idle: async () => { while (jobs.size) await Promise.all(jobs) }, // для тестов
  }
  return room
}
