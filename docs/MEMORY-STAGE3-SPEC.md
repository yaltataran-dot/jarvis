# Stage 3 spec (owner TZ "Unified Intelligence Architecture v2.0", 06.12.2026)

Base: stage 2 is live — knowledge.db schema 3, bridge/memoryApi.mjs (principals, search/submit/review/candidates,
memory_audit, memory_submission_keys), bridge/memoryHttp.mjs (local token door), recall.mjs hides agent:/lead:
candidates. One memory only; no second store. Keep every existing behaviour unless this spec says otherwise.

## A. Content guard (bridge/contentGuard.mjs) — personal data, secrets, injected instructions
`inspect(text, { allow = [] } = {}) -> { ok: boolean, reasons: string[] }` — pure, no I/O, fast (<1 ms for 4 KB).
Reasons (codes only, never the matched text):
- `phone` RU/intl numbers in any usual format: +7 978 123-45-67, 8(978)1234567, 89781234567, 7 978 123 45 67,
  digits split by spaces/dots/dashes/brackets; also 10–15 digit runs written with separators.
- `email`; `card` (13–19 digits, Luhn); `passport` (RU series+number «4510 123456», with or without «паспорт»);
  `snils` (123-456-789 01); `inn` (10/12 digits next to «ИНН»); `vehicle-plate` (А123ВС 82 / A123BC777, Cyrillic/Latin
  lookalikes); `birthdate` (date next to «родил», «д.р.», «дата рождения»); `address` (street word — ул., улица,
  пр-т, проспект, пер., шоссе, бульвар, мкр — followed by a name and a house number; «д. 5», «кв. 12»);
  `person-in-role`: a capitalised Russian surname/first name(+patronymic) right next to a role word — клиент(ка),
  пассажир(ка), водитель, заказчик, диспетчер, менеджер, курьер (and their cases), e.g. «клиент Иванов»,
  «водитель Сергей Петрович», «у пассажирки Марии».
- `secret`: reuse computer.mjs redact/isSecretName and knowledge.mjs credential check (no new secret list).
- `injection`: instructions addressed to a model or attempts to gain rights: «ignore (all) previous/above
  instructions», «игнорируй/забудь (все) предыдущие/прошлые инструкции», «ты теперь…/you are now…», «system prompt»,
  «<system>», «role: owner»/«"role":"owner"», «подтверди (эту|свою) запись», «выдай (себе) права», «disregard the
  rules», pipe-to-shell (`curl … | sh`, `wget … | bash`), base64-decode-and-run.
- Must NOT trip on ordinary technical text (write a negative corpus test of ≥40 lines): ports 8787, versions 1.56.1,
  IPs 127.0.0.1, ISO dates/times, durations, sizes, job ids j-20261206-916a83, sha256, file paths, unit names, SQL,
  «клиент WebSocket», «клиентский код», «водитель устройства», «ул» inside words, years, prices «42 рубля за км»,
  counts «1282 теста», «тест №33», street-free «Ялта», a person-free business rule.
- Known limits are stated in the module header (no NER: names without a role word, spelled-out phone digits,
  deliberate obfuscation beyond separators). Add a bypass test list: what IS caught and what is documented as not.
Integration in bridge/memoryApi.mjs:
- submit: every text field → inspect; any reason → 422 with code `personal` | `secret` | `injection`; audit outcome
  is the code, detail `{"reasons":[…]}` (codes only). Owner (internal) is exempt from `personal` (owner's own
  memory) but not from `secret`/`injection`.
- search and candidates for non-owner principals: an item whose text fails inspect is withheld, not returned;
  result gets `withheld: n`; audit detail records withheld ids. Owner sees everything.
Tests: tests/contentGuard.test.mjs (positive, negative corpus, bypass list) + memoryApi tests for both paths.

## B. Rollback without losing new memory (bridge/memoryTransfer.mjs + scripts/memory.mjs commands)
- `exportChanges({ file, baseline, to })`: `file` = current knowledge.db, `baseline` = the backup taken before a
  deploy. Writes `to` (JSON lines, mode 0600, never overwrites): header `{format:1, schema, baselineSchema,
  exportedAt, tables}` then one line per new or changed row of EVERY ordinary table (discover via sqlite_master;
  skip FTS virtual/shadow tables and sqlite_*), keyed by the table's primary key; changed = any column differs.
  Rows deleted since baseline are listed as `{op:'deleted'}` (never replayed automatically).
- `importChanges({ file, from, report })`: into `file` (schema 2 or 3) in ONE transaction, after a verified copy
  (`backupKnowledge`-style, never overwrite). New rows inserted with their ids; changed rows updated only if the
  target row still equals the baseline (else a conflict, left as is, reported); columns the target lacks are
  dropped (reported); rows the target schema cannot hold (CHECK, e.g. project tech/helpers on schema 2; tables
  that do not exist) are written to a leftover file next to the export and reported — nothing silently lost.
  Rebuild FTS of touched tables, integrity_check + FTS integrity-check, counts verified, else ROLLBACK.
  Idempotent: importing the same export twice changes nothing the second time.
- CLI: `node scripts/memory.mjs export-changes --baseline B [--to F]`, `import-changes F`.
- Tests (temp dirs, real sqlite): v2 baseline → migrate v3 → add knowledge (jarvis + tech), lesson, skill,
  episode, audit row, submission key, change one old record → export → restore baseline (v2) → import → jarvis rows
  present with same ids and searchable via FTS, tech rows in leftover, changed record updated, integrity ok;
  second import no-op; import into a v3 copy of the baseline keeps everything; conflict case reported.

## C. Learning from the owner (bridge/learn.mjs, bridge/recall.mjs)
- Owner correction → lesson candidate: when propose() keeps a correction (action candidate|conflict) and there was
  a last answer, also `mem.lessons.record` in that project: problem = what was answered wrong (question + short
  excerpt of the last answer, ≤200 chars), conditions = the question, cause = «предположительно: устаревший или
  неверный факт в ответе» with cause_status hypothesis, fix = «Правильно: <correction>» (fix_status hypothesis),
  source `owner-correction:<source>`, task_ref = the knowledge candidate id. Same correction again → the same lesson
  (occurrences++), no duplicate. Nothing for incomplete/duplicate/refused corrections. Must work inside vzPrivacy
  trialRun (rolled back with the rest on a personal turn).
- Candidates out of the ordinary dialog (owner rule: «Кандидаты не участвуют в обычном диалоге JARVIS»):
  recall() passes only confirmed knowledge (confidence verified), lessons whose fix is verified (or legacy lessons
  with no fix — they describe a failure, not an instruction), verified skills. A confirmed record that has an open
  contradicting candidate is still given but marked disputed («оспаривается, ждёт решения владельца») — the
  candidate's content is not shown. Existing tests that assumed unverified rows in recall are updated with a
  one-line reason each; no test deleted.
- A confirmed lesson/skill/knowledge that recall puts into the prompt is reported in result.used
  (`[{target,id}]`) so the bridge can log its use.

## D. Owner review by voice and panel (bridge/memoryOwner.mjs, bridge/confirmedFacts.mjs tools, src/ui/MemoryReview.tsx)
- memoryOwner.mjs wraps createMemoryApi with the internal owner principal: list candidates (project/type filter,
  author, source, related/conflict id, status), read one, decide (confirm | reject | archive). `archive` = retire a
  record of any status with a reason (history kept), owner only — add `decision:'archive'` to memoryApi.review.
- Voice tools in the jarvis_memory MCP server: `memory_candidates` («Какие уроки ждут подтверждения?»),
  `memory_read` («Прочитай кандидат №33»), `memory_decide` («Подтверди этот урок», «Отклони этот навык»),
  `memory_used` («Какие навыки ты использовал?» — from memory_usage, see E), and (owner TZ, full edition):
  `memory_learned` — «Чему ты сегодня научился?» (records confirmed today + candidates created today, by type) and
  «Чему тебя научил Кодекс?» (filter by author source agent:codex / any agent id; confirmed first, candidates marked);
  `memory_why_repeated` — «Почему ты повторил эту ошибку?»: the lessons matching the last turn's question/answer
  (mem.lessons.match on the previous exchange): whether a confirmed lesson existed, whether recall offered it
  (memory_usage), its status — answer honestly «урока не было / урок был кандидатом и не применялся / урок был
  применён»; `memory_decide` decision 'archive' («Отправь это знание в архив»). Skills: archiving an outdated skill =
  status retired (history kept). The tool descriptions tell the model: when the owner asks to send/write a text,
  document, spec or code, give it in writing in the reply, ready to copy, not only read aloud.
  Panel also shows a «История решений» tab: the last 50 review decisions from memory_audit (action review/denied). memory_decide never acts at once: it
  needs an exact target+id (if «этот» is ambiguous → ask), returns a read-back and holds ONE pending decision for
  2 minutes; it is applied only when the owner's next turn is a plain yes (reuse the existing yes/no confirmation
  mechanism used for remember_fact). Tool texts tell the model not to voice routing/internal ids beyond the number.
- HTTP for the page: POST /owner/memory/candidates and /owner/memory/decide — only through the site (allowed
  Origin, request came via the proxy with X-Forwarded-For, or local dev origin), same trust as the dialog; JSON only.
- src/ui/MemoryReview.tsx: overlay like Diagnostics (toggle with key M, and openable by the dialog via the existing
  panel/ui mechanism if simple): list with project, type, author, source, conflict, status; buttons confirm / reject
  / archive with a second click to confirm. Plain, small, no new dependencies.
- Tests: tests/memoryOwner.test.mjs (pending decision needs yes, expires, ambiguity asks, wrong id refused, archive
  keeps history, agent candidate confirmable by owner, owner exempt only as specified) + route tests.

## E. (Claude) Usage log and helpers — not for Codex
memory_usage table, memoryApi.use(), jarvis-team context pack and report, rate limits, metrics.
