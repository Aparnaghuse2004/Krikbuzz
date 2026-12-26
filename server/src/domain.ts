export type PredictionBucket = '0-5' | '6-10' | '11+';
export type DeliveryFact = { runs: number; extras: number; extraType: string | null; totalRuns: number; isWicket: boolean; wicketType: string | null; batter: string; bowler: string; isLegal: boolean };
export function bucketForRuns(runs: number): PredictionBucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}
export function predictionPoints(predicted: PredictionBucket, actualRuns: number): number {
  const actual = bucketForRuns(actualRuns);
  const order: PredictionBucket[] = ['0-5', '6-10', '11+'];
  const distance = Math.abs(order.indexOf(predicted) - order.indexOf(actual));
  return distance === 0 ? 10 : distance === 1 ? 3 : 0;
}
export function overText(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}
export function validateCommentary(text: string, ball: DeliveryFact): boolean {
  const value = text.trim();
  if (!value || value.length > 220 || /[\r\n]/.test(value)) return false;
  // Reject claims of numeric score, wicket or boundary quantities that are not
  // present in this delivery's facts. Commentary stays intentionally concise.
  const numbers = [...value.matchAll(/\b\d+(?:\.\d+)?\b/g)].map(m => m[0]);
  const words: Record<string, string> = { zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10' };
  for (const word of value.toLowerCase().match(/\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten)\b/g) || []) numbers.push(words[word]);
  const allowed = new Set([String(ball.runs), String(ball.extras), String(ball.totalRuns)]);
  return numbers.every(n => allowed.has(n));
}
export function fallbackCommentary(b: DeliveryFact): string {
  if (b.isWicket) return `${b.batter} is out; the delivery is recorded as a wicket.`;
  if (b.extraType === 'wide') return `A wide adds ${b.totalRuns} to the total.`;
  if (b.extraType === 'no-ball') return `A no-ball adds ${b.totalRuns} to the total.`;
  if (b.extraType === 'bye' || b.extraType === 'leg-bye') return `${b.extras} ${b.extraType}${b.extras === 1 ? '' : 's'} add${b.extras === 1 ? 's' : ''} to the total.`;
  if (b.runs === 6) return `${b.batter} scores six from the delivery.`;
  if (b.runs === 4) return `${b.batter} scores four from the delivery.`;
  if (!b.totalRuns) return `No runs are recorded from ${b.bowler}'s delivery.`;
  return `${b.batter} scores ${b.totalRuns} from the delivery.`;
}
export function supportedMatchQuestion(question: string): boolean {
  return /top scorer|wicket|run rate|last over|last delivery|last ball|boundar|\bscore\b|how many runs/i.test(question);
}
export function isLegalDelivery(kind: 'run' | 'wide' | 'no-ball' | 'bye' | 'leg-bye'): boolean {
  return kind !== 'wide' && kind !== 'no-ball';
}
export function nextBatterIndex(events: Array<{ runs: number; extras: number; extraType: string | null; isWicket: boolean; isLegal: boolean }>, lineupSize: number): number {
  let striker = 0;
  let nonStriker = Math.min(1, lineupSize - 1);
  let next = 2;
  let legalInningsBalls = 0;
  for (const event of events) {
    if (event.isWicket && next < lineupSize) striker = next++;
    const rotationRuns = event.runs + (event.extraType === 'bye' || event.extraType === 'leg-bye' ? event.extras : 0);
    if (rotationRuns % 2 === 1) [striker, nonStriker] = [nonStriker, striker];
    if (event.isLegal) {
      legalInningsBalls++;
      if (legalInningsBalls % 6 === 0) [striker, nonStriker] = [nonStriker, striker];
    }
  }
  return striker;
}
