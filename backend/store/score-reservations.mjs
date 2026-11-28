import { DatabaseSync } from 'node:sqlite';

const ROLES = ['score-authority', 'replay-verifier'];
const HASH = /^0x[0-9a-f]{64}$/;
const APPLICATION_ID = 0x50525343;
const fail = code => { throw Object.assign(new Error(code), { code }); };

/** Private sign-once journal. Each signer operator provisions and exclusively owns one durable file. */
export class ScoreReservationStore {
  #db;
  #domain;
  constructor(path, { role, domainSeparator } = {}) {
    if (typeof path !== 'string' || !path || path === ':memory:' ||
        !ROLES.includes(role) || !HASH.test(domainSeparator)) fail('INVALID_SIGNER_STORE');
    this.#domain = domainSeparator;
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.#write(() => {
        const app = this.#db.prepare('PRAGMA application_id').get().application_id;
        const version = this.#db.prepare('PRAGMA user_version').get().user_version;
        if (app === 0 && version === 0 && !this.#db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
          this.#db.exec(`
            CREATE TABLE signer_policy (id INTEGER PRIMARY KEY CHECK(id=1), role TEXT NOT NULL, domain TEXT NOT NULL) STRICT;
            CREATE TABLE reservations (session_id TEXT PRIMARY KEY, digest TEXT NOT NULL, terminal_root TEXT NOT NULL) STRICT;
            PRAGMA application_id=${APPLICATION_ID};
            PRAGMA user_version=1;
          `);
          this.#db.prepare('INSERT INTO signer_policy VALUES (1,?,?)').run(role, domainSeparator);
        } else if (app !== APPLICATION_ID || version !== 1) fail('INVALID_SIGNER_STORE');
        const policy = this.#db.prepare('SELECT role,domain FROM signer_policy WHERE id=1').get();
        if (policy?.role !== role || policy.domain !== domainSeparator) fail('POLICY_MISMATCH');
      });
    } catch (error) { this.#db.close(); throw error; }
  }

  #write(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Install as claimScore only on a signer that independently authorizes the score before signing. */
  claimScore = request => {
    if (!request || Object.getPrototypeOf(request) !== Object.prototype ||
        Reflect.ownKeys(request).length !== 4) fail('INVALID_SCORE_CLAIM');
    const fields = ['domainSeparator', 'sessionId', 'digest', 'terminalRoot'];
    const record = Object.fromEntries(fields.map(field => {
      const d = Object.getOwnPropertyDescriptor(request, field);
      if (!d?.enumerable || typeof d.value !== 'string' || !HASH.test(d.value)) fail('INVALID_SCORE_CLAIM');
      return [field, d.value];
    }));
    if (record.domainSeparator !== this.#domain) fail('INVALID_SCORE_CLAIM');
    return this.#write(() => {
      const { sessionId, digest, terminalRoot } = record;
      const old = this.#db.prepare('SELECT digest,terminal_root FROM reservations WHERE session_id=?').get(sessionId);
      if (old) {
        if (old.digest !== digest || old.terminal_root !== terminalRoot) fail('SCORE_CONFLICT');
      } else {
        this.#db.prepare('INSERT INTO reservations VALUES (?,?,?)').run(sessionId, digest, terminalRoot);
      }
      return record;
    });
  };

  close() { this.#db.close(); }
}
