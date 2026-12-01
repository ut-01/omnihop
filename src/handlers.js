// handlers.js - the functions a `call` step runs.
//
// flow.json only NAMES a handler. The functions come from exactly two places: the library
// option `handlers`, or the file named with --handlers on the command line. Nothing here
// reads flow.json, a config file or the environment to find code, and nothing is
// evaluated from text.
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { shownTexts } = require('./shown-text');
const { walkSteps } = require('./steps');
const { scopedLocator } = require('./candidates');
const { logInfo, logWarn, logError, EVENT } = require('./log');
const { HANDLER_TIMEOUT_MS, MAX_HANDLER_CALLS, EXIT_CODE } = require('./constants');

// How much of a handler's return value is kept in the log and the run record.
const MAX_OUTPUT_LENGTH = 2000;

// Ends the whole run: whatever the handler was for did not happen.
class HandlerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HandlerError';
    this.code = 'HANDLER_FAILED';
  }
}

// Every handler name the flow calls, in first-seen order.
function referencedHandlers(steps) {
  const names = new Set();
  walkSteps(steps, (step) => {
    if (step.kind === 'call' && typeof step.handler === 'string') names.add(step.handler);
    // A check may call one when it fails.
    if (step.kind === 'assert' && typeof step.call === 'string') names.add(step.call);
  });
  return [...names];
}

// Own properties only: a flow naming "toString" must not find one.
const lookup = (handlers, name) => (
  handlers && Object.prototype.hasOwnProperty.call(handlers, name) && typeof handlers[name] === 'function'
    ? handlers[name]
    : null
);

const missingHandlers = (steps, handlers) => referencedHandlers(steps).filter((name) => !lookup(handlers, name));

const missingHandlersMessage = (names) => (
  `this flow calls handler(s) that were not provided: ${names.join(', ')}. Pass them with --handlers=<file> `
  + '(or the "handlers" library option); flow.json and config files can only name them'
);

// name -> function for everything the flow calls, bound to the object it came from. Taken
// once, before the run, so nothing can be swapped in halfway through.
function resolveHandlers(steps, handlers) {
  const missing = missingHandlers(steps, handlers);
  if (missing.length) throw new Error(missingHandlersMessage(missing));
  return new Map(referencedHandlers(steps).map((name) => [name, lookup(handlers, name).bind(handlers)]));
}

function resolveMaxCalls(value = MAX_HANDLER_CALLS) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`the handler call limit (--max-handler-calls / maxHandlerCalls) must be a positive whole number, got ${String(value)}`);
  }
  return value;
}

// --handlers=<file>: a CommonJS module whose exports are { name: function }.
function loadHandlersFile(file) {
  if (typeof file !== 'string' || !file.trim()) throw new Error('--handlers needs a file path');
  const resolved = path.resolve(file);
  logWarn(`loading handlers file ${resolved}: it is code and runs with your full user permissions - only use one you trust`);
  let handlers;
  try {
    handlers = require(resolved);
  } catch (err) {
    throw new Error(`could not load the handlers file ${resolved}: ${String(err.message).split('\n')[0]}`);
  }
  if (!handlers || typeof handlers !== 'object' || Array.isArray(handlers)) {
    throw new Error(`the handlers file ${resolved} must export an object of named functions: module.exports = { name: async (ctx, args) => {} }`);
  }
  return handlers;
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

// What the handler is given. The helpers only read, return only redacted strings and
// numbers, and stop working when the call is over.
function createContext({ stepPath, args, fields, page, scope, secrets, allowPage }) {
  let finished = false;
  const read = async (selector, fn) => {
    if (finished) throw new Error('this handler call has finished; its helpers can no longer be used');
    if (typeof selector !== 'string') throw new TypeError('a selector must be a string');
    try {
      return await fn(scopedLocator(scope, selector));
    } catch (err) {
      throw secrets.redactError(err);
    }
  };
  const context = {
    path: stepPath,
    args,
    fields: deepFreeze(secrets.redactDeep({ ...fields })),
    url: () => secrets.redactString(page.url()),
    // The trimmed text of the first match, or null. Does not wait.
    text: (selector) => read(selector, async (locator) => {
      const [text = null] = await shownTexts(locator);
      return text === null ? null : secrets.redactString(text);
    }),
    count: (selector) => read(selector, (locator) => locator.count()),
    ...(allowPage && { page }),
  };
  return { context: Object.freeze(context), finish: () => { finished = true; } };
}

// A return value as one redacted, bounded line of JSON. Every string in it is redacted
// first, before JSON escapes it again; the JSON text is then redacted too, for keys. Both
// before it is cut.
function describeOutput(value, secrets) {
  if (value === undefined) return undefined;
  let json;
  try {
    const plain = JSON.stringify(value);
    if (plain !== undefined) json = JSON.stringify(secrets.redactDeep(JSON.parse(plain)));
  } catch {
    return '[unserializable]';
  }
  if (json === undefined) return '[unserializable]';
  const safe = secrets.redactString(json);
  return safe.length > MAX_OUTPUT_LENGTH ? `${safe.slice(0, MAX_OUTPUT_LENGTH)}...` : safe;
}

const describeError = (err) => {
  try {
    return String(err?.message ?? err);
  } catch {
    return 'it threw something that cannot be printed';
  }
};

// --- stray errors -------------------------------------------------------------
//
// A rejection or throw that a handler leaves behind (a promise nobody awaits, a timer)
// would end the process, and with it every other site of a batch. Whatever starts inside a
// handler call carries that call in its async context, so it can be told apart from
// everyone else's errors, which still end the process.
const calls = new AsyncLocalStorage();
const listeners = {
  unhandledRejection: (reason) => onStray('unhandledRejection', reason),
  uncaughtException: (error) => onStray('uncaughtException', error),
};

function installTrap() {
  for (const [event, listener] of Object.entries(listeners)) {
    if (!process.listeners(event).includes(listener)) process.on(event, listener);
  }
}

function onStray(event, error) {
  const call = calls.getStore();
  if (call) {
    call.trap.add(call, error);
    return;
  }
  // Not a handler's. With nobody else listening, put Node's own behaviour back.
  if (process.listenerCount(event) > 1) return;
  process.removeListener(event, listeners[event]);
  process.nextTick(() => { throw error; });
}

let failedLate = false;
// The run is over and may already have reported success: the process must not.
function failProcess() {
  if (failedLate) return;
  failedLate = true;
  process.on('exit', (code) => { if (!code) process.exitCode = EXIT_CODE.HANDLER_FAILED; });
}

// One per run. `run` runs a handler call so that its stray errors come here, failing the
// call at once if it is still running; `check` throws the first one not yet reported;
// after `close` they can only be logged and fail the process.
function createStrayTrap(secrets) {
  let first = null;
  let reported = false;
  let closed = false;
  const trap = {
    add(call, error) {
      const message = describeError(error);
      const safe = (secrets ? secrets.redactString(message) : message).split('\n')[0];
      const failure = new HandlerError(`handler ${JSON.stringify(call.name)} left a stray error nothing caught: ${safe}`);
      failure.stepPath = call.stepPath;
      if (closed) {
        logError(`${call.stepPath} ${failure.message} (after its run had ended)`, { event: EVENT.STEP_FAILED, path: call.stepPath });
        failProcess();
        return;
      }
      first ??= failure;
      call.reject?.(failure);
    },
    run({ name, stepPath }, fn) {
      installTrap();
      const call = { trap, name, stepPath };
      return new Promise((resolve, reject) => {
        call.reject = (failure) => {
          reported = true;
          reject(failure);
        };
        calls.run(call, fn).then(resolve, reject);
      }).finally(() => { call.reject = null; });
    },
    // Rejections are reported after the microtasks that caused them: let them arrive.
    async check() {
      await new Promise((resolve) => setImmediate(resolve));
      if (!first || reported) return;
      reported = true;
      throw first;
    },
    close() { closed = true; },
  };
  return trap;
}

// Runs one call. Resolves { durationMs, output }; throws HandlerError on a timeout or
// anything the handler throws. A handler that overruns cannot be stopped, only abandoned.
async function runHandler({
  name, fn, timeoutMs = HANDLER_TIMEOUT_MS, secrets, trap = createStrayTrap(secrets), ...contextOptions
}) {
  const { context, finish } = createContext({ secrets, ...contextOptions });
  const started = Date.now();
  const timedOut = () => new HandlerError(`handler ${JSON.stringify(name)} timed out after ${timeoutMs}ms - raise this step's "timeoutMs"`);
  let timer;
  let result;
  try {
    result = await trap.run({ name, stepPath: context.path }, () => Promise.race([
      // It gets copies only: nothing here leads back to the flow's own objects.
      (async () => fn(context, context.args))(),
      new Promise((resolve, reject) => { timer = setTimeout(() => reject(timedOut()), timeoutMs); }),
    ]));
    // Synchronous work holds the timer back; it still counts.
    if (Date.now() - started > timeoutMs) throw timedOut();
  } catch (err) {
    if (err instanceof HandlerError) throw err;
    const message = describeError(err);
    // Redacted before it is cut: a multi-line secret cut first would no longer match.
    throw new HandlerError(`handler ${JSON.stringify(name)} failed: ${secrets.redactString(message).split('\n')[0]}`);
  } finally {
    clearTimeout(timer);
    finish();
  }
  await trap.check();
  const durationMs = Date.now() - started;
  const output = describeOutput(result, secrets);
  logInfo(`${context.path}call ${JSON.stringify(name)} done in ${durationMs}ms${output === undefined ? '' : `: ${output}`}`, {
    event: EVENT.HANDLER_CALLED, path: context.path, handler: name,
  });
  return { durationMs, output };
}

module.exports = {
  HandlerError,
  referencedHandlers,
  missingHandlers,
  missingHandlersMessage,
  resolveHandlers,
  resolveMaxCalls,
  loadHandlersFile,
  runHandler,
  createStrayTrap,
};
