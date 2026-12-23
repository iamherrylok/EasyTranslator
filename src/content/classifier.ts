export interface TranslationRules {
  excludeTags: Set<string>;
  stayOriginalTags: Set<string>;
  extraBlockTags: Set<string>;
  allBlockTags: Set<string>;
  inlineDisplayValues: Set<string>;
  smartMainTags: Set<string>;
  excludeClassRe: RegExp;
  stayOriginalClassRe: RegExp;
  asideMaxTextCount: number;
  asideMaxWordCount: number;
  asideMaxTextCountPerParagraph: number;
  asideMaxWordCountPerParagraph: number;
  blockMinTextCount: number;
  blockMinWordCount: number;
  paragraphMinTextCount: number;
  paragraphMinWordCount: number;
  paragraphFirstLetterFontSize: number;
  floatBlockEffectParagraphs: number;
  floatMinDimension: number;
}

const toSet = (s: string) => new Set(s.split(' '));

export const DEFAULT_RULES: TranslationRules = {
  excludeTags: toSet('TITLE LINK SCRIPT STYLE TEXTAREA SVG G NOSCRIPT BASE PRE KBD WBR RT RP META MATH CANVAS VIDEO AUDIO IFRAME OBJECT EMBED SELECT OPTION TEMPLATE'),
  stayOriginalTags: toSet('CODE TT IMG SUP SUB SAMP VAR MATH SEMANTICS MROW MO MFRAC MSUP MI MN MSQRT MJX-CONTAINER'),
  extraBlockTags: toSet('DT DD TH TD FIGCAPTION SUMMARY BR BUTTON LABEL INPUT'),
  allBlockTags: toSet('BODY HGROUP ADDRESS ARTICLE ASIDE DETAILS BLOCKQUOTE DD DL DT FIELDSET FIGCAPTION FIGURE FOOTER HEADER FORM HR MAIN SUMMARY NAV PRE SECTION TABLE THEAD TBODY TFOOT TR TD TH UL OL LI P DIV H1 H2 H3 H4 H5 H6 BR PICTURE BUTTON'),
  inlineDisplayValues: toSet('inline inline-block inline-flex inline-grid inline-table contents ruby ruby-base ruby-base-container ruby-text ruby-text-container math inline-math'),
  smartMainTags: toSet('HEADER NAV FOOTER ASIDE'),
  excludeClassRe: /(?:^|\s)(?:notranslate|et-wrapper|prism-code|enlighter-code|rc-CodeBlock|material-icons|material-symbols-outlined|material-symbols-rounded|google-symbols|sr-only|visually-hidden|visuallyhidden)(?=\s|$)/,
  stayOriginalClassRe: /(?:^|\s)(?:MathJax|MathJax_Preview|katex|mwe-math-element)(?=\s|$)/,
  asideMaxTextCount: 1000,
  asideMaxWordCount: 200,
  asideMaxTextCountPerParagraph: 67,
  asideMaxWordCountPerParagraph: 12,
  blockMinTextCount: 24,
  blockMinWordCount: 4,
  paragraphMinTextCount: 2,
  paragraphMinWordCount: 1,
  paragraphFirstLetterFontSize: 35,
  floatBlockEffectParagraphs: 4,
  floatMinDimension: 140,
};

export const CTX_IN_P = 1;
export const CTX_IN_A = 2;
export const CTX_IN_ARTICLE = 4;
export const CTX_IN_RUBY = 8;
export const CTX_PARENT_INLINE_FLEX = 16;
export const CTX_PARENT_LIST = 32;

const PURE_PUNCT_RE = /^\p{P}+$/u;
const PROSE_TAGS = toSet('P LI BLOCKQUOTE DIV');

function textStats(s: string): { ascii: boolean; words: number } {
  let ascii = true, words = 0, inW = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 127) { ascii = false; break; }
    if (c > 32 && !inW) { words++; inW = true; } else if (c <= 32) inW = false;
  }
  return { ascii, words: ascii ? words : s.length };
}

export function detectAuthorStylesheets(doc: Document): boolean {
  const sheets = doc.styleSheets;
  if (!sheets?.length) return false;
  for (let i = 0; i < sheets.length; i++) {
    if ((sheets[i].ownerNode as Element | null)?.id === 'easy-translator-injected-css') continue;
    try { if (sheets[i].cssRules?.length) return true; } catch { return true; }
  }
  return false;
}

export class DomClassifier {
  readonly rules: TranslationRules;
  readonly hasAuthorCss: boolean;
  private styleCache = new WeakMap<Element, CSSStyleDeclaration | null>();
  private win: Window;

  constructor(win: Window, rules: TranslationRules = DEFAULT_RULES) {
    this.win = win;
    this.rules = rules;
    this.hasAuthorCss = detectAuthorStylesheets(win.document);
  }

  shouldSmartExcludeLandmark(el: Element): boolean {
    const r = this.rules;
    let totalC = 0, totalW = 0;
    const stack: Element[] = [el];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (let ch = cur.firstElementChild; ch; ch = ch.nextElementSibling) {
        const tag = ch.tagName;
        if (tag === 'MAIN' || tag === 'ARTICLE') return false;
        if (r.excludeTags.has(tag)) continue;
        if (PROSE_TAGS.has(tag)) {
          let nested = false;
          for (let gc = ch.firstElementChild; gc; gc = gc.nextElementSibling) {
            if (gc.tagName === 'P' || gc.tagName === 'DIV') { nested = true; break; }
          }
          if (!nested) {
            const raw = (ch.textContent || '').trim();
            if (raw && !raw.includes('Copyright')) {
              const { ascii, words } = textStats(raw);
              if (raw.length >= r.asideMaxTextCountPerParagraph || (ascii && words >= r.asideMaxWordCountPerParagraph)) return false;
              totalC += raw.length;
              totalW += words;
              if (totalC > r.asideMaxTextCount || totalW > r.asideMaxWordCount) return false;
            }
            continue;
          }
        }
        stack.push(ch);
      }
    }
    if (totalC === 0) {
      const t = (el.textContent || '').trim();
      if (!t) return true;
      if (t.length > r.asideMaxTextCount || textStats(t).words > r.asideMaxWordCount) return false;
    }
    return true;
  }

  markSmartMainExclusions(_root: ParentNode): void {}

  getStyle(el: Element): CSSStyleDeclaration | null {
    if (!this.hasAuthorCss) {
      const st = (el as HTMLElement).style;
      return st && st.length > 0 ? st : null;
    }
    if (this.styleCache.has(el)) return this.styleCache.get(el) ?? null;
    let st: CSSStyleDeclaration | null = null;
    try { st = this.win.getComputedStyle(el); } catch {}
    this.styleCache.set(el, st);
    return st;
  }

  isStayOriginal(el: Element): boolean {
    if (this.rules.stayOriginalTags.has(el.tagName)) return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    return cls.length > 0 && this.rules.stayOriginalClassRe.test(cls);
  }

  isExcluded(el: Element, st: CSSStyleDeclaration | null = this.getStyle(el)): boolean {
    const tag = el.tagName;
    if (this.rules.excludeTags.has(tag) && !this.rules.stayOriginalTags.has(tag)) return true;

    if (el.hasAttributes()) {
      const cls = typeof el.className === 'string' ? el.className : '';
      if (cls.length > 0) {
        if (this.rules.excludeClassRe.test(cls)) return true;
        if (tag === 'TABLE' && /(?:^|\s)highlight(?=\s|$)/.test(cls)) return true;
        if (tag === 'DIV' && (cls.startsWith('codeBlockContent') || cls.startsWith('codeBlockLines'))) return true;
        if (tag === 'I' && (cls === 'fa' || cls.startsWith('fa-') || cls.includes(' fa '))) return true;
      }
      if (cls.length === 0 || el.attributes.length > 1) {
        if (el.getAttribute('aria-hidden') === 'true' || el.getAttribute('translate') === 'no' || el.getAttribute('role') === 'code' || el.getAttribute('data-et-skip') === '1') return true;
        const ce = el.getAttribute('contenteditable');
        if (ce === 'true' || ce === '') return true;
      }
    }

    if (st) {
      if (st.display === 'none' || st.opacity === '0' || st.visibility === 'hidden' || st.visibility === 'collapse') return true;
      if ((st.overflow === 'hidden' || st.position === 'absolute' || (st.clip && st.clip !== 'auto')) && el.childNodes.length > 0 && typeof el.getBoundingClientRect === 'function') {
        const r = el.getBoundingClientRect();
        if ((r.width > 0 && r.width < 4) || (r.height > 0 && r.height < 4)) {
          const t = (el.textContent || '').trim();
          if (!(t.length > 0 && PURE_PUNCT_RE.test(t))) return true;
        }
      }
    }
    return false;
  }

  isPreWhitespace(el: Element | null, st?: CSSStyleDeclaration | null): boolean {
    const s = st !== undefined ? st : el ? this.getStyle(el) : null;
    return Boolean(s?.whiteSpace && (s.whiteSpace.startsWith('pre') || s.whiteSpace === 'break-spaces'));
  }

  isLargeFloat(el: Element, st: CSSStyleDeclaration | null = this.getStyle(el)): boolean {
    if (!st) return false;
    const fl = st.float || (st as unknown as { cssFloat?: string }).cssFloat;
    if (!fl || fl === 'none' || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    return r.width >= this.rules.floatMinDimension && r.height >= this.rules.floatMinDimension;
  }

  isBlock(el: Element, flags = 0, st: CSSStyleDeclaration | null = this.getStyle(el)): boolean {
    const tag = el.tagName;
    if (flags & CTX_IN_RUBY) return false;
    if (tag === 'BUTTON' && (flags & CTX_IN_P)) return false;
    if (tag === 'SPAN' && (flags & CTX_IN_A) && (flags & (CTX_IN_P | CTX_IN_ARTICLE))) return false;
    if (this.rules.extraBlockTags.has(tag)) return true;
    if (tag === 'LI' && (flags & CTX_PARENT_LIST)) return true;
    if (flags & CTX_PARENT_INLINE_FLEX) return false;

    const disp = st ? st.display : '';
    let block = disp ? (disp === 'none' ? false : !this.rules.inlineDisplayValues.has(disp)) : this.rules.allBlockTags.has(tag);
    if (block && tag === 'RUBY') return false;
    if (block && st?.fontSize && el.childNodes.length === 1 && el.firstChild!.nodeType === 3) {
      if ((el.firstChild!.nodeValue || '').trim().length === 1 && Number.parseFloat(st.fontSize) >= this.rules.paragraphFirstLetterFontSize) block = false;
    }
    return block;
  }
}
