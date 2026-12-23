import type { ParagraphCandidate } from './walker.js';

const STYLE_ID = 'easy-translator-injected-css';
const WRAPPER_CLASS = 'et-wrapper';
const PLACEHOLDER_RE = /<et(\d+)><\/et\1>/g;
const styledDocs = new WeakSet<Document>();

export const INJECTED_CSS = `.et-wrapper{font-feature-settings:normal}.et-wrapper.et-block>.et-block-inner{display:inline-block;margin:8px 0 6px}.et-wrapper.et-block.et-float-safe>.et-block-inner{display:inline;margin:0}.et-wrapper.et-pre{white-space:pre-wrap!important}.et-loading-spinner{display:inline-block!important;width:10px!important;height:10px!important;margin:0 0 0 6px!important;vertical-align:middle!important;border-radius:50%!important;border:1.5px solid rgba(156,163,175,.35)!important;border-top-color:#2563eb!important;animation:et-spin .65s linear infinite!important;box-sizing:border-box!important}@keyframes et-spin{from{transform:rotate(0)}to{transform:rotate(359deg)}}`;

export function ensureInjectedStyles(doc: Document): void {
  if (styledDocs.has(doc)) return;
  if (!doc.getElementById(STYLE_ID)) {
    const s = doc.createElement('style');
    s.id = STYLE_ID;
    s.textContent = INJECTED_CSS;
    (doc.head || doc.documentElement).appendChild(s);
  }
  styledDocs.add(doc);
}

function fillSafe(doc: Document, target: HTMLElement, text: string, ph: Map<number, Element>, prefix = ''): void {
  if (ph.size === 0) {
    (target.firstChild as Text).nodeValue = prefix ? prefix + text : text;
    return;
  }
  target.firstChild!.remove();
  if (prefix) target.appendChild(doc.createTextNode(prefix));
  PLACEHOLDER_RE.lastIndex = 0;
  let last = 0, m: RegExpExecArray | null;
  while ((m = PLACEHOLDER_RE.exec(text)) !== null) {
    if (m.index > last) target.appendChild(doc.createTextNode(text.slice(last, m.index)));
    const orig = ph.get(Number(m[1]));
    if (orig) {
      const cloned = orig.cloneNode(true) as Element;
      cloned.classList?.add('notranslate');
      cloned.setAttribute?.('translate', 'no');
      target.appendChild(cloned);
    }
    last = PLACEHOLDER_RE.lastIndex;
  }
  if (last < text.length) target.appendChild(doc.createTextNode(text.slice(last)));
}

export class BilingualRenderer {
  private wrappers = new Map<string, HTMLElement>();
  private tplCache = new Map<string, { inline: HTMLElement; block: HTMLElement }>();

  private getTemplates(doc: Document, lang: string) {
    let e = this.tplCache.get(lang);
    if (!e) {
      const inline = doc.createElement('font');
      inline.className = `notranslate ${WRAPPER_CLASS} et-inline`;
      inline.setAttribute('translate', 'no');
      inline.setAttribute('lang', lang);
      inline.appendChild(doc.createTextNode(''));

      const block = doc.createElement('font');
      block.className = `notranslate ${WRAPPER_CLASS} et-block`;
      block.setAttribute('translate', 'no');
      block.setAttribute('lang', lang);
      const br = doc.createElement('br');
      br.className = 'et-br';
      const inner = doc.createElement('font');
      inner.className = 'notranslate et-block-inner';
      inner.appendChild(doc.createTextNode(''));
      block.appendChild(br);
      block.appendChild(inner);
      e = { inline, block };
      this.tplCache.set(lang, e);
    }
    return e;
  }

  private insert(p: ParagraphCandidate, w: HTMLElement): void {
    const c = p.commonAncestor;
    const anchor = p.rootNodes[p.rootNodes.length - 1]?.nextSibling ?? null;
    if (anchor && anchor.parentNode === c) c.insertBefore(w, anchor);
    else c.appendChild(w);
  }

  mountLoading(p: ParagraphCandidate): HTMLElement | null {
    const c = p.commonAncestor;
    if (!c.isConnected) return null;
    const prev = this.wrappers.get(p.id);
    if (prev?.isConnected) return prev;
    const doc = c.ownerDocument;
    ensureInjectedStyles(doc);
    const w = doc.createElement('font');
    w.className = `notranslate ${WRAPPER_CLASS} et-loading`;
    w.setAttribute('translate', 'no');
    const sp = doc.createElement('font');
    sp.className = 'notranslate et-loading-spinner';
    w.appendChild(sp);
    this.insert(p, w);
    this.wrappers.set(p.id, w);
    return w;
  }

  mountTranslation(p: ParagraphCandidate, text: string, lang: string): HTMLElement | null {
    const c = p.commonAncestor;
    if (!c.isConnected) return null;
    const doc = c.ownerDocument;
    ensureInjectedStyles(doc);
    const tpls = this.getTemplates(doc, lang);
    const w = (p.isInline ? tpls.inline : tpls.block).cloneNode(true) as HTMLElement;
    if (p.hasFloatElement) w.className += ' et-float-safe';
    if (p.isPreWhitespace) w.className += ' et-pre';
    if (p.isInline) fillSafe(doc, w, text, p.placeholders, '\u00A0\u00A0');
    else fillSafe(doc, w.lastChild as HTMLElement, text, p.placeholders);
    const prev = this.wrappers.get(p.id);
    if (prev?.isConnected) prev.replaceWith(w);
    else this.insert(p, w);
    this.wrappers.set(p.id, w);
    return w;
  }

  removeLoading(id: string): void {
    const w = this.wrappers.get(id);
    if (w?.classList.contains('et-loading')) { w.remove(); this.wrappers.delete(id); }
  }

  restoreAll(doc: Document): void {
    if (this.wrappers.size > 0) {
      for (const w of this.wrappers.values()) w.remove();
      this.wrappers.clear();
    } else {
      doc.querySelectorAll(`.${WRAPPER_CLASS}`).forEach((el) => el.remove());
    }
  }
}
