// shown-text.js - what a person reads off an element. innerText alone is empty for a box
// somebody could be typed into and for a picture, and lists every choice of a dropdown.

// Runs in the page, so it must stay self-contained. Takes one element or a list of them.
function inPage(target) {
  const one = (el) => {
    if (el.tagName === 'INPUT') {
      // A password is never read.
      if (el.type === 'password' || el.type === 'file') return '';
      if (el.type === 'checkbox' || el.type === 'radio') return el.checked ? 'true' : 'false';
      return el.value;
    }
    if (el.tagName === 'TEXTAREA') return el.value;
    if (el.tagName === 'SELECT') return Array.from(el.selectedOptions, (option) => option.text).join(', ');
    if (el.tagName === 'IMG') return el.alt;
    // SVG and other non-HTML elements have no innerText.
    const text = el.innerText ?? el.textContent ?? '';
    if (text) return text;
    // Off screen under content-visibility:auto the browser reports no text at all.
    for (let node = el; node; node = node.parentElement) {
      if (getComputedStyle(node).contentVisibility === 'auto') return (el.textContent ?? '').trim();
    }
    return text;
  };
  return Array.isArray(target) ? target.map(one) : one(target);
}

// Like locator.innerText(), waiting for the element the same way.
const shownText = async (locator, options) => (await locator.evaluate(inPage, undefined, options)).trim();

// Every match, without waiting - like locator.allInnerTexts().
const shownTexts = async (locator) => (await locator.evaluateAll(inPage)).map((text) => text.trim());

module.exports = { shownText, shownTexts, inPage };
