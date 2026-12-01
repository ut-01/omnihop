// handlers.js - the functions a `call` step runs.
//
// flow.json only NAMES a handler. The functions come from exactly two places: the library
// option `handlers`, or the file named with --handlers on the command line. Nothing here
// reads flow.json, a config file or the environment to find code, and nothing is
// evaluated from text.
const path = require('path');
const { walkSteps } = require('./steps');
const { scopedLocator } = require('./candidates');
const { logInfo, logWarn, EVENT } = require('./log');
const { HANDLER_TIMEOUT_MS, MAX_HANDLER_CALLS } = require('./constants');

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
      const text = await locator.evaluateAll((els) => (els[0] ? els[0].innerText ?? els[0].textContent ?? '' : null));
      return text === null ? null : secrets.redactString(text.trim());
    }),
    count: (selector) => read(selector, (locator) => locator.count()),
    ...(allowPage && { page }),
  };
  return { context: Object.freeze(context), finish: () => { finished = true; } };
}

// A return value as one redacted, bounded line of JSON. Redacted before it is cut, and as
// text, so keys and escaped spellings are covered too.
function describeOutput(value, secrets) {
  if (value === undefined) return undefined;
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    return '[unserializable]';
  }
  if (json === undefined) return '[unserializable]';
  const safe = secrets.redactString(json);
  return safe.length > MAX_OUTPUT_LENGTH ? `${safe.slice(0, MAX_OUTPUT_LENGTH)}...` : safe;
}

// Runs one call. Resolves { durationMs, output }; throws HandlerError on a timeout or
// anything the handler throws. A handler that overruns cannot be stopped, only abandoned.
async function runHandler({ name, fn, timeoutMs = HANDLER_TIMEOUT_MS, secrets, ...contextOptions }) {
  const { context, finish } = createContext({ secrets, ...contextOptions });
  const started = Date.now();
  const timedOut = () => new HandlerError(`handler ${JSON.stringify(name)} timed out after ${timeoutMs}ms - raise this step's "timeoutMs"`);
  let timer;
  let result;
  try {
    result = await Promise.race([
      // It gets copies only: nothing here leads back to the flow's own objects.
      (async () => fn(context, context.args))(),
      new Promise((resolve, reject) => { timer = setTimeout(() => reject(timedOut()), timeoutMs); }),
    ]);
    // Synchronous work holds the timer back; it still counts.
    if (Date.now() - started > timeoutMs) throw timedOut();
  } catch (err) {
    if (err instanceof HandlerError) throw err;
    let message;
    try {
      message = String(err?.message ?? err);
    } catch {
      message = 'it threw something that cannot be printed';
    }
    // Redacted before it is cut: a multi-line secret cut first would no longer match.
    throw new HandlerError(`handler ${JSON.stringify(name)} failed: ${secrets.redactString(message).split('\n')[0]}`);
  } finally {
    clearTimeout(timer);
    finish();
  }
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
};
