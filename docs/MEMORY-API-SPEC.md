# Stage 2 spec: shared memory API (approved by the owner 06.12.2026)

One memory: knowledge.db (knowledge, lessons, skills, episodes). The bridge is the only writer. This module is the
single door for every non-dialog caller (Claude the lead, helpers via the hub, the panel's agents later).
Access is enforced in code here, never by instructions to a model.

## Schema v3 (bridge/knowledge.mjs)
- PROJECTS = ['jarvis', 'yug-transfer', 'shared', 'tech', 'helpers']. `shared` = the owner's private memory
  (profile, personal); renamed in stage 4, NOT now.
- New table `memory_audit` (append-only):
  `id, at, principal, via (gateway principal or ''), action ('search'|'submit'|'review'|'candidates'|'denied'|'rejected'),
   project, target ('knowledge'|'lesson'|'skill'|''), target_id, outcome (short code), detail (reason codes, counts,
   lengths; for a review, the reviewer's secret-checked note on how it was verified — NEVER the text of the knowledge, NEVER secrets)`; index on (at), (principal, at).
- migrateV2toV3: rebuild the tables whose CHECK lists projects (keep every row and every id; FTS stays consistent),
  create memory_audit, bump SCHEMA_VERSION to 3. migrateKnowledge handles 1→2→3 with the same backup-before-
  migrating and integrity checks. openKnowledge must work on v3. Test on a v2 database built by the current code:
  all rows/ids/FTS hits survive, CHECK accepts tech/helpers, rejects unknown.

## Principals (bridge/memoryApi.mjs, given in config, not hard-coded in the API)
`{ id, role: 'owner'|'lead'|'agent'|'gateway', read: [projects], write: [projects], confirm: [projects], actFor: [ids] }`
Approved defaults (exported as DEFAULT_PRINCIPALS):
- owner (internal only — the JARVIS dialog; never reachable by token): read/write/confirm all.
- claude (lead): read jarvis, tech, helpers, yug-transfer; write candidates to jarvis, tech, helpers, yug-transfer;
  confirm tech, helpers ONLY.
- codex, qwen, gpt (agents): read tech, helpers, yug-transfer, and in `jarvis` only kind 'rule'; write candidates to
  tech, helpers, yug-transfer; confirm nothing.
- instagram, yug-dev (panel agents): read/write candidates yug-transfer only; confirm nothing.
- hub (gateway): no rights of its own; may act for [codex, qwen, gpt, antigravity]; the effective principal is the agent,
  audit records via='hub'.
`shared` (owner-private) is readable/writable by owner only.

## Operations: createMemoryApi({ kb, mem, principals, now, log })
All return plain objects `{ ok, ... }` or `{ ok:false, status, code }`; every call (allowed or not) writes one audit row.
1. `search(p, { text, project, limit=5 })` — exactly ONE project per call (business projects never mixed; no
   cross-project scope like recall's shared fallback). Denied (403 'no-read') if p may not read it. Returns only
   confirmed knowledge (status active, provenance user-explicit/user-confirmed or confirmed by review) + lessons
   with a fix + verified skills of that project; for agents in `jarvis` only kind 'rule'. No candidates of others.
   Text limited, at most `limit` (≤ 10) items. Audit: ids returned.
2. `submit(p, { project, type, question/topic, text, evidence, taskRef, key })`
   type: 'fact'|'rule'|'decision'|'solution'|'recommendation'|'owner-instruction' → knowledge (kind mapping
   documented); 'lesson'|'error' → lessons.record (+ cause/fix as hypotheses, provenance 'extracted');
   'skill' → skills candidate (status not verified).
   - write right on project, else 403.
   - secrets: reject (422 'secret') if any field fails the existing credential check (knowledge.mjs redact path /
     computer.mjs redact / isSecretName) — rejected, not redacted-and-stored. Also reject personal VZ data markers
     if a detector exists (vzPrivacy) — otherwise note it.
   - size limits (LIMITS), empty text 400.
   - ALWAYS a candidate (never confirmed on submit, for any role but owner). Author recorded: source 'agent:<id>'
     (or 'lead:claude'), plus taskRef/evidence.
   - idempotency: same principal + same key → the same record, no second row (200 'duplicate').
   - duplicates: same normalized question + same answer in the project (questionKey) → no new row; return existing
     id, outcome 'duplicate'. Conflict with a confirmed record → stored as candidate linked (relatedId) and returned
     with outcome 'conflict' (reuse kb.add / learn semantics; do not invent a parallel dedupe).
3. `review(p, { id, target='knowledge', decision: 'confirm'|'reject', evidence })`
   - p must have confirm right on the record's project, else 403 'no-confirm'.
   - SELF-CONFIRM FORBIDDEN: if the record's author is p (or p acting via a gateway for the author) → 403 'self'.
   - lead (claude) must give non-empty evidence (how it was independently checked).
   - confirm → kb.confirm (supersedes old value per existing rules); reject → kb.retire with reason. Lessons:
     confirm sets fix verified with verification=evidence; skills: verify.
4. `candidates(p, { project })` — open candidates p may confirm (for the review queue).

## Tests (tests/memoryApi.test.mjs, real knowledge.db in a temp dir)
Rights matrix (read/write/confirm per principal and project), business isolation (yug-transfer search never returns
jarvis/shared rows and vice versa), agent sees only rules in jarvis, shared closed to all but owner, gateway act-for
allowed list only, secrets rejected (password=…, API key-like strings, tokens) and audited without the secret,
self-confirm refused (direct and via gateway), lead confirm needs evidence, lead cannot confirm business/owner,
duplicate and idempotent submits make no new rows, conflict marked, audit row for every call incl. denied,
audit never contains the submitted text, existing recall/dialog behaviour unchanged (existing tests stay green).
