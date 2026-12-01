// steps.js - the one definition of where a step keeps other steps. Every walker over a
// flow goes through this, so a new kind of nesting cannot be missed by some of them.
//
// A leaf module: plain objects in, no disk, no browser.

// `body` belongs to repeat and foreach; `then` and `else` to if. Looked at on every step
// whatever its kind, so the security walkers cannot be sidestepped by a mislabelled one.
const CHILD_KEYS = ['body', 'then', 'else'];

// [{ key, steps }] for each list of steps nested directly in `step`.
const childLists = (step) => CHILD_KEYS
  .filter((key) => Array.isArray(step?.[key]))
  .map((key) => ({ key, steps: step[key] }));

// Visits every step, nested ones included, in document order. `info.where` is its JSON
// location (steps[0].then[1]); `info.conditional` is true anywhere inside an if branch.
function walkSteps(steps, visit, prefix = 'steps', conditional = false) {
  if (!Array.isArray(steps)) return;
  steps.forEach((step, index) => {
    if (!step) return;
    const where = `${prefix}[${index}]`;
    visit(step, { where, conditional });
    for (const { key, steps: nested } of childLists(step)) {
      walkSteps(nested, visit, `${where}.${key}`, conditional || key !== 'body');
    }
  });
}

// The steps of one loop body as if its if branches were written inline: each `if` is
// followed by what its branches hold. Nested loops keep their own bodies to themselves.
function inlineBranches(steps) {
  return (Array.isArray(steps) ? steps : []).flatMap((step) => (
    step?.kind === 'if' ? [step, ...inlineBranches(step.then), ...inlineBranches(step.else)] : [step]
  ));
}

module.exports = { childLists, walkSteps, inlineBranches };
