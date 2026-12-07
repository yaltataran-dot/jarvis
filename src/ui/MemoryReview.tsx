import { useEffect, useState } from 'react'
import { BRIDGE_HTTP_URL } from '../config'

const types = { knowledge: 'Знание', lesson: 'Урок', skill: 'Навык' }
const decisions = { confirm: 'Подтвердить', reject: 'Отклонить', archive: 'Архивировать', restore: 'Восстановить' }
type Target = keyof typeof types
type Decision = keyof typeof decisions
type Entry = {
  id: number
  target: Target
  project: string
  author: string
  source: string
  relatedId: number | null
  status: string
  candidate: boolean
  question?: string
  answer?: string
  problem?: string
  fix?: string
  name?: string
  steps?: string[]
  usage?: { offered: number; succeeded: number; failed: number }
}
type History = {
  id: number
  at: string
  principal: string
  project: string
  target: Target | ''
  targetId: number | null
  outcome: string
  detail: string
}
type Selection = { target: Target; id: number; decision: Decision }

async function request(path: string, body: object, signal?: AbortSignal) {
  const response = await fetch(`${BRIDGE_HTTP_URL}/owner/memory/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  const result = await response.json()
  if (!response.ok || !result.ok) throw new Error(result.code ?? `HTTP ${response.status}`)
  return result
}

export function MemoryReview() {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'records' | 'history'>('records')
  const [status, setStatus] = useState('candidate')
  const [project, setProject] = useState('')
  const [type, setType] = useState('')
  const [entries, setEntries] = useState<Entry[]>([])
  const [history, setHistory] = useState<History[]>([])
  const [selection, setSelection] = useState<Selection | null>(null)
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [version, setVersion] = useState(0)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement)?.closest?.('input, textarea, select, [contenteditable="true"]')) return
      if ((event.code === 'KeyM' || event.key.toLowerCase() === 'm') && !event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        setOpen((value) => !value)
        setSelection(null)
      }
    }
    const openFromDialog = () => setOpen(true)
    window.addEventListener('memory-review', openFromDialog)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('memory-review', openFromDialog)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setLoading(true)
    setError('')
    setSelection(null)
    const body = tab === 'history' ? { history: true } : { status, project: project || undefined, type: type || undefined }
    void request('candidates', body, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setEntries(result.items ?? [])
      setHistory(result.history ?? [])
    }).catch((err) => {
      if (!controller.signal.aborted) setError(`Не удалось загрузить память (${err.message}).`)
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [open, tab, status, project, type, version])

  const decide = async (entry: Entry, decision: Decision) => {
    const { target, id } = entry
    if (selection?.target !== target || selection.id !== id || selection.decision !== decision) {
      setSelection({ target, id, decision })
      setReason('')
      return
    }
    setBusy(true)
    setError('')
    try {
      // The server issues a one-time confirmation for exactly this operation, then accepts the decision with it.
      const { confirmToken } = await request('prepare', { target, id, decision, evidence: reason.trim() || undefined })
      await request('decide', { target, id, decision, evidence: reason.trim() || undefined, confirmToken })
      setSelection(null)
      setVersion((value) => value + 1)
    } catch (err) {
      setError(`Решение не сохранено (${(err as Error).message}).`)
    } finally {
      setBusy(false)
    }
  }

  if (!open) return null
  return (
    <section className="diag" role="dialog" aria-label="Проверка памяти"
      style={{ position: 'fixed', inset: 'auto 1rem 1rem auto', width: 'min(40rem, calc(100vw - 2rem))',
        maxHeight: '80vh', overflow: 'auto', zIndex: 100, pointerEvents: 'auto' }}>
      <div className="diag-head">
        Проверка памяти <button onClick={() => { setOpen(false); setSelection(null) }}>Закрыть (M)</button>
      </div>
      <button disabled={busy} aria-pressed={tab === 'records'} onClick={() => setTab('records')}>Записи</button>{' '}
      <button disabled={busy} aria-pressed={tab === 'history'} onClick={() => setTab('history')}>История решений</button>
      {tab === 'records' && <p>
        <select aria-label="Статус" value={status} disabled={busy} onChange={(e) => setStatus(e.target.value)}>
          <option value="candidate">Кандидаты</option>
          <option value="all">Все записи</option>
          <option value="retired">Архив</option>
        </select>{' '}
        <select aria-label="Проект" value={project} disabled={busy} onChange={(e) => setProject(e.target.value)}>
          <option value="">Все проекты</option>
          {['jarvis', 'yug-transfer', 'shared', 'tech', 'helpers'].map((value) => <option key={value}>{value}</option>)}
        </select>{' '}
        <select aria-label="Тип" value={type} disabled={busy} onChange={(e) => setType(e.target.value)}>
          <option value="">Все типы</option>
          {Object.entries(types).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select>
      </p>}
      {error && <p role="alert">{error}</p>}
      {loading ? <p role="status">Загрузка…</p> : tab === 'history' ? (
        <ul>{history.map((event) => <li key={event.id}>
          {new Date(event.at).toLocaleString()} · {event.principal} · {event.project} ·{' '}
          {event.target && types[event.target]} №{event.targetId ?? '—'} · {event.outcome}
          {event.detail && <div>{event.detail}</div>}
        </li>)}</ul>
      ) : (
        <>
          {!entries.length && !error && <p>Записей нет.</p>}
          {entries.map((entry) => {
            const active = selection?.target === entry.target && selection.id === entry.id ? selection.decision : null
            return <article key={`${entry.target}:${entry.id}`} style={{ marginBlock: '1em' }}>
              <strong>{types[entry.target]} №{entry.id} · {entry.project} · {entry.candidate ? 'кандидат' : entry.status}</strong>
              <div>Автор {entry.author || '—'} · Источник {entry.source || '—'}
                {entry.relatedId != null && ` · Связанная запись №${entry.relatedId}`}
              </div>
              <div style={{ whiteSpace: 'pre-wrap' }}>{[
                entry.question ?? entry.problem ?? entry.name, entry.answer ?? entry.fix ?? entry.steps?.join('\n'),
              ].filter(Boolean).join('\n')}</div>
              {entry.usage && <div>Применение: выдано {entry.usage.offered} · успешно {entry.usage.succeeded} · неудачно {entry.usage.failed}</div>}
              {(active === 'archive' || active === 'restore') && <input aria-label="Причина" placeholder={active === 'archive' ? 'Причина архивации' : 'Причина восстановления'}
                value={reason} onChange={(e) => setReason(e.target.value)} />}
              {(['confirm', 'reject', 'archive', 'restore'] as const).filter((action) =>
                action === 'archive' ? entry.status !== 'retired' : action === 'restore' ? entry.status === 'retired' : entry.candidate,
              ).map((action) => (
                <button key={action} disabled={busy || ((active === 'archive' || active === 'restore') && action === active && !reason.trim())}
                  onClick={() => void decide(entry, action)}>
                  {active === action ? `Да, ${decisions[action].toLowerCase()}` : decisions[action]}
                </button>
              ))}
              {active && <button disabled={busy} onClick={() => setSelection(null)}>Отмена</button>}
            </article>
          })}
        </>
      )}
    </section>
  )
}
