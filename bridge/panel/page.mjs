export function panelPage(nonce, projects) {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Панель знаний</title>
<style>
:root { color-scheme: dark; font: 16px system-ui; background: #10151e; color: #eef2fa }
body { margin: auto; max-width: 90rem; padding: 1.25rem }
nav, form { display: flex; flex-wrap: wrap; gap: .55rem; margin-block: 1rem }
label { display: grid; gap: .25rem }
form { align-items: end }
[hidden] { display: none }
button, input, select { font: inherit; color: inherit; background: #1b2535; border: 1px solid #71829b; border-radius: .4rem; padding: .5rem .65rem }
button { cursor: pointer }
nav button { min-height: 44px }
button[aria-pressed=true] { background: #344c73; border-color: #9dc5ff }
:focus-visible { outline: 3px solid #a6d0ff; outline-offset: 3px }
#results { overflow: auto }
.table-scroll { overflow-x: auto }
table { width: 100%; min-width: 24rem; border-collapse: collapse; margin-block: .6rem }
th, td { padding: .5rem; border-bottom: 1px solid #39485e; text-align: left; vertical-align: top }
td { overflow-wrap: anywhere }
.badge { display: inline-block; border-radius: .4rem; padding: .1rem .4rem; background: #344c73 }
</style>
</head>
<body>
<h1>Панель знаний</h1>
<nav id="sections" aria-label="Разделы панели"></nav>
<main>
<h2 id="heading"></h2>
<form id="filters" hidden>
<label>Поисковый запрос <input name="q" type="search" maxlength="100"></label>
<label>Проект <select name="project"><option value="">Все проекты</option>${projects.map((p) => `<option value="${p}">${p}</option>`).join('')}</select></label>
<button>Найти</button>
</form>
<button id="backup" type="button" hidden>Создать резервную копию</button>
<p id="backup-policy" hidden>На панели хранятся последние 14 резервных копий. <span id="backup-space"></span></p>
<p id="status" role="status"></p>
<div id="results" role="region" aria-labelledby="heading" tabindex="0"></div>
</main>
<script nonce="${nonce}">
const sections = [
  ['overview', 'Общая статистика'], ['projects', 'Проекты'], ['search', 'Поиск знаний'],
  ['lessons', 'Каталог уроков'], ['skills', 'Каталог навыков'], ['history', 'История изменений'],
  ['contradictions', 'Противоречия'], ['stale', 'Устаревшие знания'], ['archive', 'Архив'],
  ['agents', 'Агенты и права'], ['usage', 'Журнал обращений', 'journal'], ['skills', 'Применение навыков', 'usage'],
  ['usage', 'Статистика ошибок', 'errors'], ['queues', 'Очереди'], ['backups', 'Резервное копирование'],
  ['mcp', 'Мониторинг MCP'], ['models', 'Состояние моделей'], ['claude', 'Авторизация Claude'],
]
const labels = {
  reauth: 'Нужен повторный вход', subscription: 'Подписка', expiresAt: 'Вход действует до', lastOkAt: 'Последний успешный ответ', checkedAt: 'Проверено',
  id: 'Идентификатор', name: 'Название', project: 'Проект', count: 'Количество',
  read: 'Чтение', write: 'Запись', status: 'Статус', confidence: 'Достоверность',
  question: 'Вопрос', answer: 'Ответ', problem: 'Проблема', signature: 'Сигнатура',
  agents: 'Агенты', kind: 'Тип подключения', activeJobs: 'Активные задания',
  limits: 'Лимиты', unit: 'Единица', daily: 'На день', perDay: 'На день', used: 'Использовано',
  remaining: 'Осталось', mtime: 'Изменено', size: 'Размер (байт)', jobs: 'Задания по состоянию',
  activeGraphs: 'Активные графы', activePlans: 'Активные планы', principal: 'Участник',
  action: 'Действие', outcome: 'Результат', at: 'Время', records: 'Записи', n: 'Количество',
  offered: 'Предложено', outcomes: 'Исходы', uses: 'Применения', successes: 'Успехи',
  failures: 'Ошибки', successRate: 'Успешность (%)', withheld: 'Скрыто',
  knowledge: 'Знания', lessons: 'Уроки', skills: 'Навыки', total: 'Всего',
  byProject: 'По проектам', byStatus: 'По статусам', byConfidence: 'По достоверности',
  audit: 'Записей в журнале', stale: 'Устаревшие', contradictions: 'Противоречия',
}
const nav = document.getElementById('sections')
const heading = document.getElementById('heading')
const filters = document.getElementById('filters')
const backup = document.getElementById('backup')
const backupPolicy = document.getElementById('backup-policy')
const backupSpace = document.getElementById('backup-space')
const status = document.getElementById('status')
const results = document.getElementById('results')
const base = new URL(location.pathname.replace(/\\/?$/, '/'), location.origin)
let current = 0
let request = 0

function element(tag, parent, text) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  parent.append(node)
  return node
}

function render(parent, value, key) {
  if (Array.isArray(value)) {
    if (!value.length) return element('span', parent, 'Нет записей')
    if (value.every((row) => row && typeof row === 'object')) {
      const fields = [...new Set(value.flatMap(Object.keys))]
      const wrapper = element('div', parent)
      wrapper.className = 'table-scroll'
      const table = element('table', wrapper)
      const header = element('tr', element('thead', table))
      for (const field of fields) element('th', header, labels[field] ?? field).scope = 'col'
      const body = element('tbody', table)
      for (const row of value) {
        const tr = element('tr', body)
        for (const field of fields) render(element('td', tr), row[field], field)
      }
    } else element('span', parent, value.join(', '))
  } else if (value && typeof value === 'object') {
    const list = element('dl', parent)
    for (const [field, data] of Object.entries(value)) {
      element('dt', list, labels[field] ?? field)
      render(element('dd', list), data, field)
    }
  } else {
    const cell = element('span', parent, value == null ? '—' : value === true ? 'Да' : value === false ? 'Нет' : String(value))
    if (key === 'status' || key === 'confidence') cell.className = 'badge'
  }
}

async function load(index, message) {
  current = index
  const sequence = ++request
  const [route, title, part] = sections[index]
  for (const [i, button] of [...nav.children].entries()) button.setAttribute('aria-pressed', String(i === index))
  heading.textContent = title
  filters.hidden = route !== 'search'
  backup.hidden = route !== 'backups'
  backupPolicy.hidden = backup.hidden
  backupSpace.textContent = ''
  results.replaceChildren()
  status.textContent = 'Загрузка…'
  try {
    const url = new URL('api/' + route, base)
    if (route === 'search') {
      for (const [key, value] of new FormData(filters)) if (value) url.searchParams.set(key, value)
    }
    const response = await fetch(url)
    if (!response.ok) throw new Error()
    const data = await response.json()
    if (sequence !== request) return
    status.textContent = message ?? (data.unavailable ? 'Данные временно недоступны' : '')
    if (route === 'backups') {
      const freeBytes = response.headers.get('x-panel-free-bytes')
      backupSpace.textContent = freeBytes === null ? 'Свободное место неизвестно.' :
        'Свободно ' + (Number(freeBytes) / 1e6).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' МБ.'
      render(results, data)
    } else if (part === 'errors') render(results, data.errors)
    else if (part === 'journal') render(results, { offered: data.offered, outcomes: data.outcomes })
    else if (part === 'usage') render(results, data.map(({ id, name, project, uses, successes, failures, successRate, withheld }) =>
      withheld ? { id, project, withheld } : { id, name, project, uses, successes, failures, successRate }))
    else if (route === 'agents') {
      if (!data.unavailable) render(results, { agents: data.agents })
      const rights = await fetch(new URL('api/projects', base))
      if (rights.ok) {
        const projects = await rights.json()
        if (sequence === request) {
          element('h3', results, 'Права на проекты')
          render(results, projects)
        }
      }
    } else if (!data.unavailable) render(results, data)
  } catch {
    if (sequence === request) status.textContent = [message, 'Не удалось загрузить данные'].filter(Boolean).join('. ')
  }
}

for (const [, title] of sections) {
  const index = nav.children.length
  element('button', nav, title).addEventListener('click', () => load(index))
}
filters.addEventListener('submit', (event) => {
  event.preventDefault()
  load(current)
})
backup.addEventListener('click', async () => {
  backup.disabled = true
  const sequence = request
  status.textContent = 'Создание копии…'
  try {
    const response = await fetch(new URL('api/backup', base), { method: 'POST' })
    if (!response.ok) {
      if (sequence === request) {
        status.textContent = response.status === 429 ? 'Повторите через минуту' :
          response.status === 507 ? 'Для создания копии нужно не менее 500 МБ свободного места' : 'Не удалось создать копию'
      }
      return
    }
    const data = await response.json()
    if (sequence === request) await load(current, 'Копия создана: ' + data.name)
  } catch {
    if (sequence === request) status.textContent = 'Не удалось создать копию'
  } finally {
    backup.disabled = false
  }
})
load(0)
</script>
</body>
</html>`
}
