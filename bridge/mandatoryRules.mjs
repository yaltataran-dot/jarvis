import { canonicalJSON, fingerprint, rebuildManifest, ruleFields } from './ruleManifest.mjs'

const immutable = ['id', 'version', 'project', 'audience', 'priority', 'text', 'enforcement', 'sha256', 'proposed_by']
const fields = immutable.slice(0, -2).join(', ')

// A separate schema extension on the same connection. No knowledge schema migration.
export function createMandatoryRules(db, { projects, inspect, now = () => new Date() }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mandatory_rules (
      id INTEGER NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, audience TEXT NOT NULL,
      priority INTEGER NOT NULL, text TEXT NOT NULL, enforcement TEXT NOT NULL, sha256 TEXT NOT NULL,
      proposed_by TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'active', 'retired')),
      approved_by TEXT, approved_at TEXT, retired_at TEXT, PRIMARY KEY (id, version)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS mandatory_rules_active ON mandatory_rules(id) WHERE status = 'active';
    CREATE TRIGGER IF NOT EXISTS mandatory_rules_insert BEFORE INSERT ON mandatory_rules
    WHEN NEW.status <> 'draft' OR NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL OR NEW.retired_at IS NOT NULL
      OR EXISTS (SELECT 1 FROM mandatory_rules WHERE id = NEW.id AND (version = NEW.version OR project <> NEW.project))
    BEGIN SELECT RAISE(ABORT, 'mandatory rule must be a new draft'); END;
    CREATE TRIGGER IF NOT EXISTS mandatory_rules_delete BEFORE DELETE ON mandatory_rules
    BEGIN SELECT RAISE(ABORT, 'mandatory rule versions are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS mandatory_rules_update BEFORE UPDATE ON mandatory_rules
    WHEN ${immutable.map((key) => `OLD.${key} IS NOT NEW.${key}`).join(' OR ')}
      OR NOT (
        (OLD.status = 'draft' AND NEW.status = 'active' AND NEW.approved_by IS 'owner'
          AND NEW.approved_at IS NOT NULL AND NEW.retired_at IS NULL)
        OR (OLD.status = 'active' AND NEW.status = 'retired' AND OLD.approved_by IS NEW.approved_by
          AND OLD.approved_at IS NEW.approved_at AND NEW.retired_at IS NOT NULL)
      )
    BEGIN SELECT RAISE(ABORT, 'invalid mandatory rule transition'); END;
    CREATE TABLE IF NOT EXISTS mandatory_release_approvals (
      fingerprint TEXT PRIMARY KEY, manifest TEXT NOT NULL, approved_at TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS mandatory_release_approvals_insert BEFORE INSERT ON mandatory_release_approvals
    WHEN EXISTS (SELECT 1 FROM mandatory_release_approvals WHERE fingerprint = NEW.fingerprint)
    BEGIN SELECT RAISE(ABORT, 'mandatory release already approved'); END;
    CREATE TRIGGER IF NOT EXISTS mandatory_release_approvals_update BEFORE UPDATE ON mandatory_release_approvals
    BEGIN SELECT RAISE(ABORT, 'mandatory release approvals are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS mandatory_release_approvals_delete BEFORE DELETE ON mandatory_release_approvals
    BEGIN SELECT RAISE(ABORT, 'mandatory release approvals are immutable'); END;
    CREATE TABLE IF NOT EXISTS rule_deliveries (
      id INTEGER PRIMARY KEY, at TEXT NOT NULL, executor TEXT NOT NULL, project TEXT NOT NULL,
      seq INTEGER NOT NULL, fingerprint TEXT NOT NULL, rules TEXT NOT NULL,
      outcome TEXT NOT NULL, delivery_id INTEGER REFERENCES rule_deliveries(id)
    ) STRICT;
  `)
  const get = db.prepare('SELECT * FROM mandatory_rules WHERE id = ? AND version = ?')
  const insert = db.prepare(`INSERT INTO mandatory_rules (${fields}, sha256, proposed_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const list = db.prepare('SELECT * FROM mandatory_rules ORDER BY id, version')
  const active = db.prepare(`SELECT ${fields}, sha256 FROM mandatory_rules WHERE status = 'active' ORDER BY priority, id`)
  const retire = db.prepare("UPDATE mandatory_rules SET status = 'retired', retired_at = ? WHERE id = ? AND status = 'active'")
  const record = db.prepare('INSERT INTO rule_deliveries (at, executor, project, seq, fingerprint, rules, outcome, delivery_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const transaction = (fn) => {
    db.exec('SAVEPOINT mandatory_rule_change')
    try {
      const result = fn()
      db.exec('RELEASE mandatory_rule_change')
      return result
    } catch (err) {
      db.exec('ROLLBACK TO mandatory_rule_change; RELEASE mandatory_rule_change')
      throw err
    }
  }
  function propose(input, author) {
    const rule = ruleFields(input)
    if (!projects.includes(rule.project) || !inspect(rule.text).ok) throw new Error('rule rejected by project or content policy')
    const sha256 = fingerprint(rule)
    const existing = get.get(rule.id, rule.version)
    if (existing?.sha256 === sha256) return existing
    insert.run(...Object.values(rule), sha256, author)
    return get.get(rule.id, rule.version)
  }

  return {
    propose,
    importDrafts: (rules) => transaction(() => rules.map((rule) => propose(rule, 'import'))),
    get: (id, version) => get.get(id, version),
    list: () => list.all(),
    active: () => active.all(),
    // Called only by the authenticated owner desk after confirmation.
    decide(id, version, decision) {
      return transaction(() => {
        const rule = get.get(id, version)
        if (!rule) return { ok: false, status: 404, code: 'not-found' }
        const at = now().toISOString()
        if (decision === 'activate' && rule.status === 'draft') {
          if (db.prepare('SELECT 1 FROM mandatory_rules WHERE id = ? AND version >= ? AND approved_at IS NOT NULL').get(id, version)) {
            return { ok: false, status: 409, code: 'newer-version-approved' }
          }
          retire.run(at, id)
          db.prepare("UPDATE mandatory_rules SET status = 'active', approved_by = 'owner', approved_at = ? WHERE id = ? AND version = ?").run(at, id, version)
        } else if (decision === 'retire' && rule.status === 'active') {
          retire.run(at, id)
        } else {
          return { ok: false, status: 409, code: 'invalid-rule-transition' }
        }
        return { ok: true, outcome: decision, record: get.get(id, version) }
      })
    },
    approveRelease(manifest) {
      return transaction(() => {
        const release = fingerprint(manifest)
        if (fingerprint(rebuildManifest(manifest, active.all())) !== release) {
          return { ok: false, status: 409, code: 'active-rules-changed' }
        }
        if (!db.prepare('SELECT 1 FROM mandatory_release_approvals WHERE fingerprint = ?').get(release)) {
          db.prepare('INSERT INTO mandatory_release_approvals VALUES (?, ?, ?)')
            .run(release, canonicalJSON(manifest), now().toISOString())
        }
        return { ok: true, outcome: 'approve', fingerprint: release, seq: manifest.seq }
      })
    },
    delivery({ executor, project, seq, fingerprint: release, rules }, outcome = 'offered', deliveryId = null) {
      return Number(record.run(now().toISOString(), executor, project, seq, release,
        JSON.stringify(rules.map(({ id, version, sha256 }) => ({ id, version, sha256 }))), outcome, deliveryId).lastInsertRowid)
    },
  }
}
