// browser-events.js - the things a page does that are not a step: dialogs, downloads and
// new tabs. Without a listener Playwright cancels every dialog and throws every download
// away without a word, so a replay could "pass" having done neither.
const fs = require('fs');
const path = require('path');

// "../../x" or ".bashrc" from a server must stay an ordinary file in our own folder.
function safeFileName(suggested) {
  const name = path.basename(String(suggested || '').replace(/\\/g, '/'))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return name.slice(-200) || 'download';
}

function unusedPath(dir, name, taken) {
  const { name: stem, ext } = path.parse(name);
  let candidate = path.join(dir, name);
  for (let n = 2; taken.has(candidate) || fs.existsSync(candidate); n += 1) {
    candidate = path.join(dir, `${stem}-${n}${ext}`);
  }
  taken.add(candidate);
  return candidate;
}

// Listens on every page of `page`'s context for the length of one run.
//   downloadsDir  where files are saved; without it they are reported and not kept
//   onWarning     ({ type, message, path? })
function watchPageEvents(page, { downloadsDir = null, onWarning }) {
  const context = page.context();
  const listeners = [];
  const saving = [];
  const downloads = [];
  const failures = [];
  const taken = new Set();
  const waiting = new Set();
  // The answers recorded for the step that is acting, in the order its dialogs appear.
  let armed = { answers: [], path: '' };

  const reportUnused = () => {
    if (!armed.answers.length) return;
    onWarning({
      type: 'dialog-missing',
      path: armed.path,
      message: 'the recording answered a dialog after this step, but none appeared',
    });
    armed = { answers: [], path: '' };
  };

  const onDialog = (watched) => async (dialog) => {
    // Somebody else (a library caller, a call handler) is answering this page's dialogs.
    if (watched.listenerCount('dialog') > 1) return;
    const type = dialog.type();
    // What Playwright does by itself: leaving the page is allowed.
    if (type === 'beforeunload') return dialog.accept().catch(() => {});
    if (type === 'alert') return dialog.dismiss().catch(() => {});
    const answer = armed.answers.shift();
    if (!answer) {
      onWarning({
        type: 'dialog-dismissed',
        path: armed.path,
        message: `a ${type} dialog ${JSON.stringify(dialog.message().slice(0, 120))} was cancelled; to accept it, `
          + 'add "dialogs": [{ "accept": true }] to the step that opens it',
      });
      return dialog.dismiss().catch(() => {});
    }
    return (answer.accept ? dialog.accept(answer.text) : dialog.dismiss()).catch(() => {});
  };

  const onDownload = (download) => {
    for (const resolve of waiting) resolve(true);
    const name = safeFileName(download.suggestedFilename());
    saving.push((async () => {
      try {
        if (!downloadsDir) {
          const failure = await download.failure();
          if (failure) throw new Error(failure);
          downloads.push({ name, path: null });
          return;
        }
        fs.mkdirSync(downloadsDir, { recursive: true });
        const target = unusedPath(downloadsDir, name, taken);
        await download.saveAs(target);
        downloads.push({ name: path.basename(target), path: target, bytes: fs.statSync(target).size });
      } catch (err) {
        failures.push({ name, message: err.message.split('\n')[0] });
      }
    })());
  };

  const watch = (target) => {
    const dialog = onDialog(target);
    target.on('dialog', dialog);
    target.on('download', onDownload);
    listeners.push([target, 'dialog', dialog], [target, 'download', onDownload]);
  };
  context.pages().forEach(watch);
  context.on('page', watch);

  return {
    // Call before each action. `answers` is the step's `dialogs`.
    arm(answers, stepPath) {
      reportUnused();
      armed = { answers: (answers || []).slice(), path: stepPath };
    },
    // True once a download starts, false if none does in time. Call before the action.
    nextDownload(timeoutMs) {
      return new Promise((resolve) => {
        const done = (value) => {
          clearTimeout(timer);
          waiting.delete(done);
          resolve(value);
        };
        const timer = setTimeout(() => done(false), Math.min(timeoutMs, 2 ** 31 - 1));
        waiting.add(done);
      });
    },
    // Waits for every started download to finish and returns what happened.
    async finish() {
      reportUnused();
      await Promise.all(saving);
      return { downloads, failures };
    },
    dispose() {
      // A wait left over from a step that failed would keep the program running.
      for (const done of [...waiting]) done(false);
      context.off('page', watch);
      for (const [target, event, fn] of listeners) target.off(event, fn);
    },
  };
}

module.exports = { watchPageEvents, safeFileName };
