import { load } from "cheerio";
import { sha256, stableJson } from "../lib/ids.ts";
import type { ResearchMaterial } from "./profile.ts";

export const RESEARCH_PROCESSING_VERSION = "reliability-1";
const superscript: Record<string, string> = Object.fromEntries(Array.from("0123456789+-=()in").map((c, i) => [c, Array.from("⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁱⁿ")[i]!]));
const subscript: Record<string, string> = Object.fromEntries(Array.from("0123456789+-=()").map((c, i) => [c, Array.from("₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎")[i]!]));

const qualifier = /^\s*(?:\(|(?:in|when|with|for|and|but|at|among|where|if|or|while)\b)/i;
// A truncated tag can contain flag attributes as well as key/value pairs.
const attributeToken = /(?:^|\s)(?:(?:hidden|disabled|role|title|href|style|class|id|lang|tabindex|inert|checked|selected|autofocus)(?=\s|$)|(?:aria|data)-|\w+_\w+)/i;

// Only build this index for ambiguous comparisons. An enclosing <p> owns
// its </p> even when several "0.01<P ... (P>...)" expressions intervene.
// Any remaining matching ends indicate actual markup, even in long passages.
function closedMarkup(markup: string): Set<number> {
  const closed = new Set<number>();
  const byTag = new Map<string, { wrappers: number; ambiguous: number[] }>();
  for (const tag of markup.matchAll(/<(\/?)(p[-‐‑]value|[a-z])(?=[\s>])([^<>]*)>/gi)) {
    const key = tag[2]!.toLowerCase();
    const state = byTag.get(key) ?? { wrappers: 0, ambiguous: [] };
    byTag.set(key, state);
    if (tag[1]) {
      if (state.wrappers) state.wrappers--;
      else if (state.ambiguous.length) closed.add(state.ambiguous.pop()!);
    } else if (qualifier.test(key === "p" ? tag[3]!.replace(/^\svalue\s/i, "") : tag[3]!)) {
      state.ambiguous.push(tag.index);
    } else state.wrappers++;
  }
  return closed;
}

/** Parse scientific HTML once. Comparisons are text, not an arbitrary <…> tag span.
 * Recognise encoded markup without decoding &lt; comparisons before the HTML parser.
 * The output is also safe to normalise again (plain P < 0.05 survives).
 */
export function scientificText(value: string): string {
  // Strip only simple emphasis around the statistical symbol before
  // scanning a compound expression. Never unwrap elements with attributes.
  const markup = value.replace(/\(\s*<(i|em)>p<\/\1>(?=\s*(?:[<>≤≥=]|&(?:gt|lt);|&#(?:62|60|x3[ce]);))/gi, t => t.replace(/<[^>]*>/g, ""))
    .replace(/&lt;(\/?(?:i|b|em|strong|p|h[1-6]|div|br|sup|sub|span)(?:\s[^&<>]*?)?\s*\/?)&gt;/gi, "<$1>");
  let closed: Set<number> | undefined;
  // A letter immediately after '<' can start an element and swallow a
  // comparison and its caveats. Leave normal tags and attributes intact.
  const protectedMarkup = markup.replace(
    /([a-z0-9０-９]\s*)<(?=[a-z]{1,4}\s*(?:[<≤≥=]|&lt;)|p[-‐‑]value(?:$|[.,;:!?)\]](?=$|\s|<)|[，。；：！？）\u3400-\u9fff]|\s*<=?\s*(?:[0-9０-９]|\.[0-9])|(?:[≤≥]|&lt;|&#60;|&#x3c;)=?\s*(?:[0-9０-９]|\.[0-9]))|[a-z](?:$|[.,;:!?)\]，。；：！？）\u3400-\u9fff])|(p[-‐‑]value|[a-z])\s([^<>]*)(>?))/gi,
    (match: string, left: string, symbol: string | undefined, tail: string | undefined, gt: string | undefined, offset: number) => {
      if (tail === undefined || !symbol) return left + "&lt;";
      // A custom <p-value> tag is possible. Require both a numeric lower
      // bound and a second comparison, including a partially encoded '>'.
      const named = symbol.length > 1;
      const start = offset + left.length;
      const end = start + 2 + symbol.length + tail.length;
      // A following bound in text may be followed by (n=...), too.
      // Keep the same assignment checks as for the other forms.
      const spacedBound = named && /^\s*(?:[≤≥]|&lt;|&#60;|&#x3c;)=?\s*(?:\d|\.\d)/i.test(tail);
      if (spacedBound) {
        if (gt || attributeToken.test(tail) || /(?:^|\s)\w+\s*=/.test(tail)) return match;
      } else if (gt || named) {
        const encoded = /(?:&gt;|&#62;|&#x3e;|[≥≤])/i.exec(tail);
        if (!gt && !encoded) return match;
        const context = encoded ? tail.slice(0, encoded.index) : tail;
        const before = /^p$/i.test(symbol) ? context.replace(/^value\s/i, "") : context;
        const after = encoded ? tail.slice(encoded.index + encoded[0].length) : markup.slice(end + 1, end + 33);
        if (context.length > 256 || !qualifier.test(before) || attributeToken.test(encoded ? tail : before)) return match;
        if (!/(?:(?:[(,;]\s*|\b(?:with|and|or|not|but|while|where|adjusted|corrected|groups|arms)\s+)(?:p[-‐‑\s]value|[a-z])|\blimit of)\s*$/i.test(before)) return match;
        const pValue = named || before !== context || /\bp[-‐‑\s]value\s*$/i.test(before);
        if (pValue) {
          if (!/^p/i.test(symbol) || !/[0-9０-９]\s*$/.test(left)) return match;
          if (!/^=?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?(?=[^\w.]|\.(?:\s|$)|$)/i.test(after)) return match;
        } else if (!/^\s*(?:\d|\.\d|[a-z]\b)/i.test(after)) return match;
        closed ??= closedMarkup(markup);
        if (closed.has(start)) return match;
      }
      // A truncated tag may still carry attributes. Only excuse numeric
      // assignments in the following text, e.g. "with n=10" or "(t = 3)".
      // A numeric >= can straddle an entity boundary. Only remove that
      // equals sign from the attribute check, never from the actual text.
      const checked = tail.replace(/(&gt;|&#62;|&#x3e;|&lt;|&#60;|&#x3c;)=(?=\s*(?:\d|\.\d))/gi, "$1");
      if (checked.includes("=")) {
        const quotedContext = qualifier.test(tail) && !attributeToken.test(tail);
        const remaining = checked.replace(/(?:^|[\s(])[ntxp]\s*=\s*(["']?)(?:\d+(?:\.\d+)?|\.\d+)\1(?=$|[\s)\],;:。；，、）]|\.(?:\s|$))/gi,
          (assignment: string, quote: string, at: number) => {
            if (!quote) return "";
            // Do not expose a bare or truncated quoted HTML attribute.
            const next = checked.slice(at + assignment.length);
            return quotedContext && /^(?:[)\],;:。；，、）]|\.(?:\s|$)|\s+(?:(?:and|or|but not when)\s+[ntxp]\s*=|(?:in|participants|patients)\s+\w))/i.test(next) ? "" : assignment;
          });
        if (remaining.includes("=")) return match;
      }
      return left + "&lt;";
    },
  );
  const $ = load(protectedMarkup, {}, false);
  $("script,style,noscript").remove();
  for (const [selector, alphabet, marker] of [["sup", superscript, "^"], ["sub", subscript, "_"]] as const) {
    $(selector).each((_, e) => {
      const text = $(e).text();
      $(e).replaceWith(Array.from(text).every(c => c in alphabet) ? Array.from(text).map(c => alphabet[c]).join("") : `${marker}{${text}}`);
    });
  }
  $("br").replaceWith("\n");
  $("p,div,h1,h2,h3,h4,h5,h6,li,section").each((_, e) => { $(e).prepend("\n"); $(e).append("\n"); });
  return $.root().text().replace(/\u00a0/g, " ").replace(/[\t\r ]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function researchMaterialFingerprint(material: ResearchMaterial): string {
  return sha256(stableJson({ title: material.title, text: material.bodyText || material.excerpt || "", bibliography: material.bibliography ?? null, materialKind: material.materialKind ?? null }));
}
