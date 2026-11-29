import { DatabaseSync } from 'node:sqlite';

// The store classes own private connections and do not accept a database factory. Enrol their
// connections during synchronous construction only; never leave a global hook across an await.
// The installed guards then belong to each connection/statement, not to the calling async task.
// This covers internal continuations, catch/finally writes, and statements prepared before a fence.
const enrolled = new WeakMap();
const rollback = sql => /^\s*ROLLBACK\s*;?\s*$/i.test(sql);

function enrol(db, writer, original, onOpen) {
  if (enrolled.has(db)) {
    if (enrolled.get(db) !== writer) throw new Error('SQLite connection already belongs to another writer');
    return;
  }
  enrolled.set(db, writer);
  Object.defineProperties(db, {
    exec: { value(sql) {
      // Allow an aborted transaction to release its lock even after the generation is revoked.
      if (!rollback(sql)) writer.assert();
      return original.exec.call(db, sql);
    } },
    prepare: { value(sql) {
      writer.assert();
      const statement = original.prepare.call(db, sql);
      for (const name of ['run', 'get', 'all', 'iterate']) {
        const execute = statement[name];
        Object.defineProperty(statement, name, { value(...args) {
          writer.assert();
          const result = execute.apply(statement, args);
          if (name !== 'iterate') return result;
          // iterate() is lazy: the SQL step happens in next(), possibly after an await/fence.
          return {
            [Symbol.iterator]() { return this; },
            next(...values) { writer.assert(); return result.next(...values); },
            return(...values) { return result.return(...values); },
          };
        } });
      }
      return statement;
    } },
  });
  onOpen?.(db.location());
}

/** Construct a store synchronously and attach its writer gate to every SQLite connection it uses. */
export function openFencedStore(writer, construct, { onOpen } = {}) {
  writer.assert();
  const prototype = DatabaseSync.prototype;
  const original = { exec: prototype.exec, prepare: prototype.prepare };
  const opened = new Set();
  for (const name of Object.keys(original)) {
    prototype[name] = function (...args) {
      enrol(this, writer, original, path => { opened.add(this); onOpen?.(path); });
      return this[name](...args);
    };
  }
  try {
    const store = construct();
    if (store?.then) throw new TypeError('A fenced store constructor must be synchronous');
    return store;
  } catch (error) {
    // A constructor can throw before the composition has received an object to register for close.
    for (const db of opened) { try { db.close(); } catch {} }
    throw error;
  } finally {
    Object.assign(prototype, original);
  }
}
