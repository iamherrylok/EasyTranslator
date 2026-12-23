import {
  CTX_IN_A,
  CTX_IN_ARTICLE,
  CTX_IN_P,
  CTX_IN_RUBY,
  CTX_PARENT_INLINE_FLEX,
  CTX_PARENT_LIST,
  DomClassifier,
  type TranslationRules,
} from './classifier.js';

export interface ParagraphCandidate {
  id: string;
  commonAncestor: Element;
  rootNodes: Node[];
  flatNodes: Node[];
  sourceText: string;
  placeholders: Map<number, Element>;
  placeholderIds: number[];
  isInline: boolean;
  hasFloatElement: boolean;
  isPreWhitespace: boolean;
}

const URL_RE = /^https?:\/\/\S+$/i;
const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const NUM_PUNCT_RE = /^[0-9.,/#!$%^&*;:{}=\-_`~()+\s。，、：；！？%]+$/;
const ZERO_WIDTH_RE = /^[\u200B\u200C\u200D\u2060\uFEFF\s]+$/;
const EMOJI_ONLY_RE = /^[\p{Extended_Pictographic}\p{Emoji_Component}\uFE0F\u200D\s]+$/u;
const PLACEHOLDER_RE = /<et\d+><\/et\d+>/g;
const SPACE_RE = /\s+/g;
const EMPTY_MAP = new Map<number, Element>();
const EMPTY_IDS: number[] = [];

export function isTranslatableText(text: string, rules: TranslationRules): boolean {
  const s = text.includes('<et') ? text.replace(PLACEHOLDER_RE, '').trim() : text.trim();
  const len = s.length;
  if (len === 0) return false;
  const c0 = s.charCodeAt(0);
  if ((c0 === 64 || c0 === 35) && !s.includes(' ')) return false;
  if ((c0 === 104 || c0 === 72) && s.includes('://') && URL_RE.test(s)) return false;
  if (s.includes('@') && !s.includes(' ') && EMAIL_RE.test(s)) return false;

  // Single-pass ASCII fast path: proves presence of letters & counts words without running regexes
  let ascii = true, hasLetter = false, words = 0, inW = false;
  for (let i = 0; i < len; i++) {
    const ch = s.charCodeAt(i);
    if (ch > 127) { ascii = false; break; }
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) hasLetter = true;
    if (ch > 32 && !inW) { words++; inW = true; } else if (ch <= 32) inW = false;
  }
  if (ascii) return hasLetter && len >= rules.paragraphMinTextCount && words >= rules.paragraphMinWordCount;
  if (ZERO_WIDTH_RE.test(s) || NUM_PUNCT_RE.test(s) || EMOJI_ONLY_RE.test(s)) return false;
  return len >= rules.paragraphMinWordCount;
}

function collectRange(first: Node, last: Node): Node[] {
  if (first === last) return [first];
  const out: Node[] = [];
  for (let cur: Node | null = first, g = 0; cur && g < 10_000; cur = cur.nextSibling, g++) {
    out.push(cur);
    if (cur === last || cur.contains(last)) break;
  }
  return out;
}

function resolveAnchor(flat: Node[], boundary: Element): { commonAncestor: Element; rootNodes: Node[] } {
  const len = flat.length;
  const first = flat[0];
  const fp = first.parentElement;
  if (fp && fp.tagName !== 'RUBY') {
    let same = true;
    for (let i = 1; i < len; i++) if (flat[i].parentElement !== fp) { same = false; break; }
    if (same) return { commonAncestor: fp, rootNodes: len === 1 ? [first] : collectRange(first, flat[len - 1]) };
  }

  const chains = flat.map((n) => {
    const c: Element[] = [];
    for (let cur = n.parentNode; cur; cur = cur.parentNode) {
      if (cur.nodeType === 1) c.push(cur as Element);
      if (cur === boundary) break;
    }
    return c;
  });
  let lca = boundary;
  const restSets = chains.slice(1).map((c) => new Set(c));
  for (const cand of chains[0]) {
    if (cand.tagName !== 'RUBY' && restSets.every((s) => s.has(cand))) { lca = cand; break; }
  }
  let firstDc: Node | null = null, lastDc: Node | null = null;
  for (let i = 0; i < len; i++) {
    let cur: Node | null = flat[i];
    while (cur && cur.parentNode !== lca) cur = cur.parentNode;
    if (cur) { if (!firstDc) firstDc = cur; lastDc = cur; }
  }
  return { commonAncestor: lca, rootNodes: firstDc && lastDc ? collectRange(firstDc, lastDc) : [first] };
}

function serializeNodes(flat: Node[], isPreWs: boolean) {
  if (flat.length === 1 && flat[0].nodeType === 3) {
    const raw = flat[0].nodeValue || '';
    const sourceText = isPreWs ? raw : raw.includes('\n') || raw.includes('  ') || raw.includes('\t') ? raw.replace(SPACE_RE, ' ').trim() : raw.trim();
    return { sourceText, placeholders: EMPTY_MAP, placeholderIds: EMPTY_IDS };
  }
  let placeholders: Map<number, Element> | null = null;
  let placeholderIds: number[] | null = null;
  let out = '';
  for (let i = 0; i < flat.length; i++) {
    const n = flat[i];
    if (n.nodeType === 1) {
      if (!placeholders) { placeholders = new Map(); placeholderIds = []; }
      const idx = placeholders.size;
      placeholders.set(idx, n as Element);
      placeholderIds!.push(idx);
      const tok = `<et${idx}></et${idx}>`;
      out += isPreWs || !out || out.charCodeAt(out.length - 1) <= 32 ? tok : ' ' + tok;
    } else if (n.nodeType === 3) {
      let t = n.nodeValue || '';
      if (!isPreWs) {
        t = t.replace(SPACE_RE, ' ');
        if (out) {
          const last = out.charCodeAt(out.length - 1);
          if (last <= 32) t = t.trimStart();
          else if (last === 62 && t.length > 0 && t.charCodeAt(0) > 32 && !',.;:!?)]}'.includes(t[0])) t = ' ' + t;
        }
      }
      out += t;
    }
  }
  return { sourceText: isPreWs ? out : out.trim(), placeholders: placeholders ?? EMPTY_MAP, placeholderIds: placeholderIds ?? EMPTY_IDS };
}

function shouldInline(text: string, ancestor: Element, classifier: DomClassifier): boolean {
  const clean = text.includes('<et') ? text.replace(PLACEHOLDER_RE, 'X').trim() : text;
  if (clean.length <= classifier.rules.blockMinTextCount && !clean.includes('\n')) {
    let words = 0, inW = false;
    for (let i = 0; i < clean.length; i++) {
      if (clean.charCodeAt(i) > 32 && !inW) { words++; inW = true; } else if (clean.charCodeAt(i) <= 32) inW = false;
    }
    if (words <= classifier.rules.blockMinWordCount) return true;
  }
  const disp = classifier.getStyle(ancestor)?.display;
  return Boolean(disp && disp.includes('flex'));
}

export interface WalkOptions { shouldContinue?: () => boolean; maxSliceMs?: number }

/** Zero-object-allocation parallel-array stack DFS with optional time-slice yielding. */
export async function walkDocument(root: Element, classifier: DomClassifier, options: WalkOptions = {}): Promise<ParagraphCandidate[]> {
  const maxSliceMs = options.maxSliceMs ?? 16;
  const checkSlice = maxSliceMs < 1e7;
  const paragraphs: ParagraphCandidate[] = [];
  let seq = 0, flatNodes: Node[] = [], curContainer: Element = root, isPreWs = classifier.isPreWhitespace(root), floatRem = 0;
  let sliceStart = checkSlice ? performance.now() : 0;

  const flush = () => {
    if (flatNodes.length === 0) return;
    const { commonAncestor, rootNodes } = resolveAnchor(flatNodes, curContainer);
    const { sourceText, placeholders, placeholderIds } = serializeNodes(flatNodes, isPreWs);
    if (isTranslatableText(sourceText, classifier.rules)) {
      const hasFloatElement = floatRem > 0;
      if (floatRem > 0) floatRem--;
      paragraphs.push({
        id: String(++seq),
        commonAncestor,
        rootNodes,
        flatNodes,
        sourceText,
        placeholders,
        placeholderIds,
        isInline: shouldInline(sourceText, commonAncestor, classifier),
        hasFloatElement,
        isPreWhitespace: isPreWs,
      });
    }
    flatNodes = [];
  };

  const tagFlags = (tag: string, parentFlags: number, st: CSSStyleDeclaration | null) => {
    let f = parentFlags & (CTX_IN_P | CTX_IN_A | CTX_IN_ARTICLE | CTX_IN_RUBY);
    if (tag === 'P') f |= CTX_IN_P;
    else if (tag === 'A') f |= CTX_IN_A;
    else if (tag === 'ARTICLE') f |= CTX_IN_ARTICLE;
    else if (tag === 'RUBY') f |= CTX_IN_RUBY;
    else if (tag === 'UL' || tag === 'OL') f |= CTX_PARENT_LIST;
    if (st?.display === 'inline-flex') f |= CTX_PARENT_INLINE_FLEX;
    return f;
  };

  // Parallel primitive stacks (0 frame object allocations across entire traversal!)
  const nodeStack: (Node | null)[] = [root.firstChild];
  const flagStack: number[] = [tagFlags(root.tagName, 0, classifier.getStyle(root))];
  const restoreCStack: (Element | null)[] = [null];
  const restorePStack: boolean[] = [false];
  let sp = 0, steps = 0;

  while (sp >= 0) {
    const child = nodeStack[sp];
    if (!child) {
      const rc = restoreCStack[sp];
      if (rc) { flush(); curContainer = rc; isPreWs = restorePStack[sp]; }
      sp--;
      continue;
    }
    nodeStack[sp] = child.nextSibling;

    const nt = child.nodeType;
    if (nt === 3) {
      const val = child.nodeValue;
      if (val && (isPreWs || val.trim().length > 0)) flatNodes.push(child);
      continue;
    }
    if (nt !== 1) continue;

    if (checkSlice && (++steps & 255) === 0 && performance.now() - sliceStart > maxSliceMs) {
      await new Promise<void>((r) => setTimeout(r, 0));
      if (options.shouldContinue?.() === false) return paragraphs;
      sliceStart = performance.now();
    }

    const el = child as Element;
    const tag = el.tagName;
    if (classifier.rules.smartMainTags.has(tag) && classifier.shouldSmartExcludeLandmark(el)) { flush(); continue; }

    const st = classifier.getStyle(el);
    const curFlags = flagStack[sp];
    if (classifier.isExcluded(el, st)) {
      if (classifier.isBlock(el, curFlags, st)) flush();
      continue;
    }
    if (st && classifier.isLargeFloat(el, st)) floatRem = classifier.rules.floatBlockEffectParagraphs;

    const block = classifier.isBlock(el, curFlags, st);
    if (classifier.isStayOriginal(el)) { if (block) flush(); else flatNodes.push(el); continue; }
    if (tag === 'BR') { flush(); continue; }

    const nextFlags = tagFlags(tag, curFlags, st);
    const sr = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
    const srFirst = sr?.mode === 'open' ? sr.firstChild : null;

    if (block) {
      flush();
      const prevC = curContainer, prevP = isPreWs;
      curContainer = el;
      isPreWs = prevP || classifier.isPreWhitespace(el, st);
      if (srFirst) { sp++; nodeStack[sp] = srFirst; flagStack[sp] = nextFlags; restoreCStack[sp] = prevC; restorePStack[sp] = prevP; }
      sp++; nodeStack[sp] = el.firstChild; flagStack[sp] = nextFlags; restoreCStack[sp] = srFirst ? null : prevC; restorePStack[sp] = prevP;
    } else {
      if (srFirst) { sp++; nodeStack[sp] = srFirst; flagStack[sp] = nextFlags; restoreCStack[sp] = null; restorePStack[sp] = false; }
      if (el.firstChild) { sp++; nodeStack[sp] = el.firstChild; flagStack[sp] = nextFlags; restoreCStack[sp] = null; restorePStack[sp] = false; }
    }
  }

  flush();
  return paragraphs;
}
