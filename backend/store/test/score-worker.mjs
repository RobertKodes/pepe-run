import { parentPort, workerData } from 'node:worker_threads';
import { SessionStore } from '../index.mjs';
const { path, options, action, args, barrier } = workerData;
const store = new SessionStore(path, { ...options, clock: () => 1000, authorize: () => true });
parentPort.postMessage({ ready: true });
Atomics.wait(new Int32Array(barrier), 0, 0);
try { parentPort.postMessage({ value: store[action](...args) }); }
catch (error) { parentPort.postMessage({ code: error.code, message: error.message }); }
finally { store.close(); }
