export type Busy = { chat: string; task: string; status: string; log: string[] }
// extra: additional status lines under the name (the secretary's Telegram counters)
export type Card = { key: string; role: string; name: string; acc: string; busy: Busy[]; extra: string[] }
export type ChatView = { key: string; name: string; busy: Busy }

// Telegram secretary files, all under ~/.claude (see hooks/telegram.ts)
export type TgUser = { id: number; username?: string; alt?: number[] } // alt: the same person's other accounts
// team-telegram-ids.json
export type TgConfig = { chatId: number; users: { me: TgUser; katya: TgUser; lili: TgUser }; tested: boolean }
// team-status/tg/lock.json: who polls Telegram, the update offset, who the bot saw lately
export type TgLock = {
  sid: string
  ts: number
  offset?: number
  pending?: { update_id: number; message?: object }[] // упоминания с хвостом пересылок, ждущие следующего опроса
  seen: { chats: { id: number; title: string }[]; users: { id: number; username?: string; name: string }[] }
}
// replyIds: Telegram messages already counted as answers (a repeated update is skipped)
export type TgQuestion = { n: number; text: string; from: string; msgId: number; answer?: string; by?: string; via?: 'tg' | 'chat'; replyIds?: number[] }
// team-status/tg/batches/<id>.json
export type TgBatch = { id: string; sid: string; project: string; chatId: number; createdAt: number; delivered?: boolean; questions: TgQuestion[] }
// from: who wrote it (absent in old items: lili); card: the item gets a new-chat card (absent in old items: never)
export type TgPerson = 'me' | 'katya' | 'lili'
export type InboxItem = { n: number; kind: 'bug' | 'feature'; text: string; msgId: number; ts: number; from?: TgPerson; card?: true; files?: string[] }
// team-status/tg/cards/<n>.json: who offered the item's card (with the exact spawn_task fields) and whether it was made
export type CardArgs = { title: string; initiation: 'own_initiative'; background: string; cwd?: string; prompt: string }
export type CardFile = { state: 'offered' | 'carded'; sid: string; ts: number; args?: CardArgs; used?: true }
// team-status/tg/inbox.json: not yet sorted into a project
export type TgInbox = { next: number; items: InboxItem[] }
// team-status/tg/channels.json: channel name → the chat that subscribed last
export type TgChannels = Record<string, { sid: string; ts: number }>
// team-status/tg/mail/<msgId>.json: a group message passed on to a channel
export type TgMail = { channel: string; from: TgPerson; text: string; msgId: number; ts: number; delivered?: true; files?: string[] }
// team-status/tg/journal/<day>.json: a finished team agent's last message
export type TgJournal = { agentId: string; role: string; task: string; project: string; report: string; ts: number }
// team-status/tg/tracker.json: Яндекс Трекер. since — до какого updatedAt смотрели; seen: ключ → updatedAt назначения, которое уже разобрали (пинг был или не нужен);
// board: лента задач, добавленных на доску — номер доски и ключи задач, которые были на ней в прошлый опрос (другая доска, старый формат или нет поля — первый проход, тихий);
// pings: устарело, больше не пишется (старые файлы читаются); errAt — когда последний раз жаловались в группу на ошибку опроса; nextAt — не опрашивать раньше
export type TgTracker = { since?: string; seen: Record<string, string>; pings: Record<string, string>; board?: { id: number; keys: string[] }; errAt?: number; nextAt?: number }
// team-ideas/<projectKey>.json
// taken: inbox items taken into work in this project; done once the author was told
export type Ideas = {
  ideas: { text: string; by: string; ts: number; msgId?: number }[]
  taken: { n: number; kind: 'bug' | 'feature'; from: TgPerson; text: string; msgId: number; ts: number; done?: true }[]
}

declare module 'claude-code' {
  interface PluginState {
    team: { cards: Card[]; chat: ChatView | null }
  }
}
