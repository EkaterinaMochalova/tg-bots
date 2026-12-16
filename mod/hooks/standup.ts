import { api, load, readLock, readyConfig, save } from './telegram'
import type { Io } from './telegram'

// Пн–пт в 12:10 МСК лидер напоминает группе о дейлике в 12:15. Окно 12:10–12:14: позже не шлём —
// если компьютер спал, напоминание за этот день пропадает. ponytail: праздники не учитываем.
const STATE = 'team-status/tg/standup.json'
const MSK = 3 * 3600_000
export const TEXT = `Через 5 минут, в 12:15, дейлик. <a href="${process.env.TG_CALL_URL || 'https://example.com/'}">Подключиться к звонку</a>` // ссылка из config.json (callUrl)

export function due(now: number, last?: string): boolean {
  const t = new Date(now + MSK)
  const min = t.getUTCHours() * 60 + t.getUTCMinutes()
  const wd = t.getUTCDay()
  return wd >= 1 && wd <= 5 && min >= 12 * 60 + 10 && min < 12 * 60 + 15 && last !== t.toISOString().slice(0, 10)
}

export async function standupPoll(io: Io, sid: string): Promise<void> {
  const now = io.now()
  const s = await load<{ last?: string }>(io, STATE, {})
  if (!due(now, s.last) || (await readLock(io))?.sid !== sid) return
  const cfg = await readyConfig(io)
  await api(io, 'sendMessage', { chat_id: cfg.chatId, text: TEXT, parse_mode: 'HTML', link_preview_options: { is_disabled: true } })
  await save(io, STATE, { last: new Date(now + MSK).toISOString().slice(0, 10) })
}
