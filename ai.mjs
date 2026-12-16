// Разговор с моделью OpenAI: Responses API, цикл с инструментами. Без библиотек.
// Деньги или лимит расходов, а не частота запросов: повторять бесполезно
const broke = e => /insufficient_quota|credit_balance|(spend|usage)_limit/.test(`${e.code} ${e.type}`)
const URL = 'https://api.openai.com/v1/responses'
const ROUNDS = 12
const sleep = ms => new Promise(r => setTimeout(r, ms))

export class AiError extends Error {
  constructor(status, code, type) {
    super(`OpenAI: ${status ?? 'нет связи'} ${code ?? ''}`.trim()) // без текста ответа: в нём бывает часть запроса или ключа
    Object.assign(this, { status, code, type })
  }
}

export const apology = e => {
  const why =
    broke(e) ? 'На балансе API закончились деньги или исчерпан лимит расходов.'
    : e.status === 401 ? 'Ключ API не принят, проверьте config.json.'
    : e.status === 403 ? 'API отказал в доступе: не тот ключ или регион.'
    : e.code === 'model_not_found' ? 'Этому ключу недоступна модель из config.json.'
    : e.status === 429 ? 'Слишком много запросов сразу, попробуйте через минуту.'
    : 'Не получилось ответить: сбой связи с моделью. Попробуйте ещё раз.'
  return e.acted ? `${why} Часть действий уже могла выполниться, проверьте, прежде чем повторять.` : why
}

async function post(key, body, fetchFn, wait) {
  for (let left = 2; ; left--) {
    let res, json
    try {
      res = await fetchFn(URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180_000),
      })
      json = await res.json()
    } catch {} // обрыв или не JSON: ниже
    if (res?.ok && json) return json
    const e = new AiError(res?.status, json?.error?.code, json?.error?.type)
    const again = !res || res.status >= 500 || (res.status === 429 && !broke(e))
    if (!left || !again) throw e
    await sleep(wait * (3 - left))
  }
}

// Ссылки [текст](адрес) Telegram без разметки показывает как есть, поэтому разворачиваем
const plain = s => s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `${t}: ${u.replace(/[?&]utm_source=openai$/, '')}`).trim()

// tools: свои { name, description, parameters, run } и встроенные { type }. Вернёт текст или '' (отказ, пусто).
export async function ask({ key, model, system, messages, tools, fetchFn = fetch, wait = 2000 }) {
  const input = [...messages]
  let acted = false
  try {
    for (let i = 0; i < ROUNDS; i++) {
      const res = await post(key, {
        model,
        instructions: system,
        input,
        tools: tools.map(({ run, ...t }) => (run ? { type: 'function', strict: false, ...t } : t)),
        reasoning: { effort: 'low' },
        max_output_tokens: 8000,
        store: false, // переписку у OpenAI не храним, поэтому рассуждения возвращаем сами
      }, fetchFn, wait)
      const calls = res.output.filter(x => x.type === 'function_call')
      // обрезанный ответ может нести половину аргументов: такие вызовы не выполняем
      if (!calls.length || res.status === 'incomplete') {
        return plain(res.output.flatMap(x => (x.type === 'message' ? x.content.flatMap(c => (c.type === 'output_text' ? [c.text] : [])) : [])).join(''))
      }
      input.push(...res.output)
      for (const c of calls) {
        let output
        try {
          const t = tools.find(x => x.run && x.name === c.name)
          if (!t) throw new Error('нет такого инструмента')
          const args = JSON.parse(c.arguments || '{}')
          acted = true
          output = await t.run(args)
        } catch (e) {
          output = `Ошибка: ${e.message}`
        }
        input.push({ type: 'function_call_output', call_id: c.call_id, output: String(output) })
      }
    }
    return 'Запутался: слишком много шагов. Проверьте, что уже сделано, и попросите по частям.'
  } catch (e) {
    throw Object.assign(e, { acted })
  }
}
