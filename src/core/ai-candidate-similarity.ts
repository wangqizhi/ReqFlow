import type { AIDraft } from './ai';
import type { Item } from './domain';

type TextSignature = { text: string; segments: string[]; grams: Set<string> };
export type CandidateMatch = { item: Item; score: number; evidence: string[] };

function signature(value: string, limit: number): TextSignature {
  const segments = (value.slice(0, limit).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+(?:[ \t]+[\p{L}\p{N}]+)*/gu) || [])
    .map(segment => segment.replace(/\s+/g, ''));
  const text = segments.join('');
  const chars = Array.from(text);
  return { text, segments, grams: new Set(chars.slice(2).map((char, index) => chars[index] + chars[index + 1] + char)) };
}

function overlap(a: TextSignature, b: TextSignature, exactMinimum: number, minimum: number, threshold: number) {
  if (a.text === b.text) return a.text.length >= exactMinimum ? 1 : 0;
  const [small, large] = a.text.length <= b.text.length ? [a, b] : [b, a];
  if (small.text.length < minimum) return 0;
  if (large.text.includes(small.text)) return 0.8 + 0.19 * small.text.length / large.text.length;
  if (!small.grams.size) return 0;
  let shared = 0;
  for (const gram of small.grams) if (large.grams.has(gram)) shared++;
  const dice = 2 * shared / (small.grams.size + large.grams.size);
  return dice >= threshold && shared >= minimum - 2 ? dice : 0;
}

function excerpts(a: TextSignature, b: TextSignature) {
  const found: string[] = [];
  for (const segment of a.segments) {
    const size = Math.min(18, Math.max(4, Math.floor(segment.length / 3)));
    for (let offset = 0; offset <= segment.length - size; offset++) {
      const excerpt = segment.slice(offset, offset + size);
      if (!b.text.includes(excerpt) || found.some(previous => previous.includes(excerpt) || excerpt.includes(previous))) continue;
      found.push(excerpt);
      if (found.length === 2) return found;
      offset += size - 1;
    }
  }
  return found;
}

export function indexProjectRequirements(items: Item[]) {
  return items.map(item => ({ item, title: signature(item.title || '', 300), body: signature(item.body || '', 4000) }));
}

export function similarProjectRequirements(candidate: AIDraft, requirements: ReturnType<typeof indexProjectRequirements>): CandidateMatch[] {
  const title = signature(candidate.title, 300);
  const body = signature(candidate.body, 4000);
  return requirements.flatMap(original => {
    const titleScore = overlap(title, original.title, 3, 5, 0.73);
    const bodyScore = overlap(body, original.body, 8, 12, 0.56);
    const score = Math.max(titleScore, bodyScore);
    if (!score) return [];
    const evidence = [];
    if (titleScore) evidence.push(title.text === original.title.text ? '标题相同' : '标题相近');
    if (bodyScore) evidence.push(body.text === original.body.text ? '正文相同' : '正文相近');
    const shared = new Set([
      ...(titleScore ? excerpts(title, original.title) : []),
      ...(bodyScore ? excerpts(body, original.body) : []),
    ]);
    if (shared.size) evidence.push(...Array.from(shared).slice(0, 3).map(value => '「' + value + '」'));
    return [{ item: original.item, score, evidence }];
  }).sort((a, b) => b.score - a.score || a.item.number.localeCompare(b.item.number)).slice(0, 3);
}
