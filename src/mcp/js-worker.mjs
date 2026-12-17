/** The persistent evaluator lives off the host thread. Only API calls cross the bridge. */
import { createEvaluator } from './js-evaluator.mjs';
import { createGuest, errorData } from './js-guest.mjs';
import { parentPort, workerData } from 'node:worker_threads';
import { AsyncLocalStorage } from 'node:async_hooks';
import { types } from 'node:util';

const evaluator = await createEvaluator();

function fatal(error) {
  parentPort.postMessage({ kind: 'fatal', error: errorData(error) });
  process.exit(1);
}
// Escaped async exceptions invalidate the worker, unlike ordinary cell failures.
process.on('uncaughtExceptionMonitor', fatal);
process.on('unhandledRejection', fatal);

const storage = new AsyncLocalStorage();
// node:util types also recognise values created in the evaluator's own realm.
const guest = createGuest({
  post: message => parentPort.postMessage(message),
  types,
  scope: { get: () => storage.getStore(), run: (run, fn) => storage.run(run, fn) },
  setGlobal: (name, value) => { evaluator.context[name] = value; },
});
Object.assign(evaluator.context, guest.globals(workerData.globals));
parentPort.on('message', message => {
  if (message.kind === 'run') { guest.runCell(message.run, () => evaluator.evaluate(message.code, message.run), message.prelude).catch(fatal); return; }
  guest.receive(message);
});
