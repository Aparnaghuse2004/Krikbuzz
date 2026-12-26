import { describe, expect, it } from 'vitest';
import { bucketForRuns, fallbackCommentary, isLegalDelivery, nextBatterIndex, overText, predictionPoints, supportedMatchQuestion, validateCommentary } from './domain.js';

describe('cricket domain helpers', () => {
  it('formats overs from legal balls only', () => {
    expect(overText(0)).toBe('0.0');
    expect(overText(5)).toBe('0.5');
    expect(overText(6)).toBe('1.0');
    expect(overText(19)).toBe('3.1');
  });
  it('does not consume legal balls for wides or no-balls', () => {
    expect(isLegalDelivery('wide')).toBe(false);
    expect(isLegalDelivery('no-ball')).toBe(false);
    expect(isLegalDelivery('bye')).toBe(true);
    expect(isLegalDelivery('leg-bye')).toBe(true);
  });
  it('maps runs to prediction buckets and scores exact/adjacent/far guesses', () => {
    expect([0, 5, 6, 10, 11].map(bucketForRuns)).toEqual(['0-5', '0-5', '6-10', '6-10', '11+']);
    expect(predictionPoints('6-10', 8)).toBe(10);
    expect(predictionPoints('0-5', 7)).toBe(3);
    expect(predictionPoints('0-5', 14)).toBe(0);
  });
  it('rotates striker on odd runs and at the end of a legal over', () => {
    expect(nextBatterIndex([{ runs: 1, extras: 0, extraType: null, isWicket: false, isLegal: true }], 5)).toBe(1);
    const over = Array.from({ length: 6 }, (_, i) => ({ runs: i === 0 ? 1 : 0, extras: 0, extraType: null, isWicket: false, isLegal: true }));
    expect(nextBatterIndex(over, 5)).toBe(0);
    expect(nextBatterIndex([{ runs: 0, extras: 1, extraType: 'wide', isWicket: false, isLegal: false }], 5)).toBe(0);
  });
  it('validates generated commentary and uses explicit, fact-only fallbacks', () => {
    const ball = { runs: 4, extras: 0, extraType: null, totalRuns: 4, isWicket: false, wicketType: null, batter: 'A. Sharma', bowler: 'J. Singh', isLegal: true };
    expect(validateCommentary('A. Sharma scores four from the delivery.', ball)).toBe(true);
    expect(validateCommentary('A. Sharma hits a six in the 19th over.', ball)).toBe(false);
    expect(validateCommentary('', ball)).toBe(false);
    expect(fallbackCommentary(ball)).toContain('scores four');
  });
  it('keeps illegal deliveries out of legal-ball over calculations', () => {
    expect(overText(12)).toBe('2.0');
    expect(isLegalDelivery('wide')).toBe(false);
    expect(isLegalDelivery('no-ball')).toBe(false);
  });
  it('accepts grounded Ask the Match topics and rejects unsupported prompts', () => {
    expect(supportedMatchQuestion('Who is the top scorer?')).toBe(true);
    expect(supportedMatchQuestion('How many wickets have fallen?')).toBe(true);
    expect(supportedMatchQuestion('Will India win the tournament?')).toBe(false);
  });
});
