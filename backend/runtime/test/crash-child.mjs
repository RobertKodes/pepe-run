// Test-only abrupt death at cross-database/protocol boundaries. No credentials leave this fixture.
import { writeSync } from 'node:fs';
import { makeEnv, testClock } from './fixtures.mjs';
const [dir, mode = 'input-acked'] = process.argv.slice(2), c = testClock(), env = makeEnv(dir, c), b = env.buy(21, { royal: true });
const rt = env.runtime(), o = await rt.start({ credential: b.credential, entryId: b.entryId, requestId: 'crash' });
let connection = o;
const die = () => {
  const st = rt.inspect(o.sessionId).state;
  // Synchronous pipe write pins the crash boundary before the intercepted operation returns.
  writeSync(1, JSON.stringify({ sessionId: o.sessionId, elapsed: c.mono, tick: st.tick, livesLeft: st.livesLeft,
    savedAtTick: st.savedAtTick, mode }) + '\n');
  process.kill(process.pid, 'SIGKILL');
  throw new Error('SIGKILL failed');
};
for (let i = 0; i < 40; i++) { c.advance(); await rt.tickAll(); }
if (mode.startsWith('reconnect')) {
  while (rt.inspect(o.sessionId).state.savedAtTick < 0) { c.advance(); await rt.tickAll(); rt.snapshot(o.sessionId, o.token); }
  await rt.disconnect(o.sessionId, o.token);
  c.advance(); await rt.tickAll();
  if (mode === 'reconnect-disconnected') {
    const original = env.store.disconnect.bind(env.store);
    env.store.disconnect = (...args) => { original(...args); return die(); };
  }
  if (mode === 'reconnect-committed') {
    const original = env.store.reconnect.bind(env.store);
    env.store.reconnect = (...args) => { original(...args); return die(); };
  }
  connection = await rt.reconnect({ sessionId: o.sessionId, credential: b.credential });
}
if (mode === 'input-staged') env.store.commitInputs = () => die();
if (mode === 'terminal-prepared') {
  const original = env.store.finish.bind(env.store);
  env.store.finish = (...args) => { original(...args); return die(); };
  await rt.finish(o.sessionId, connection.token);
} else {
  await rt.input(o.sessionId, connection.token, [{ seq: 1, action: 'jump_start', clientTick: rt.inspect(o.sessionId).state.tick }]);
  await die();
}
