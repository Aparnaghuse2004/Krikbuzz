export type PredictionBucket = '0-5' | '6-10' | '11+';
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
