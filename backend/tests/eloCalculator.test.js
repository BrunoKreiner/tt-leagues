const { calculateNewElos, calculateExpectedScore } = require('../src/utils/eloCalculator');

describe('ELO Calculator', () => {
  test('expected score symmetry', () => {
    const a = calculateExpectedScore(1200, 1200);
    expect(a).toBeCloseTo(0.5, 6);

    const high = calculateExpectedScore(1350, 1200);
    const low = calculateExpectedScore(1200, 1350);
    expect(high + low).toBeCloseTo(1.0, 6);
  });

  test('player 1 win increases rating (best of 3)', () => {
    const res = calculateNewElos(1200, 1200, 33, 31, true, 2, 1);
    expect(res.newRating1).toBeGreaterThan(1200);
    expect(res.newRating2).toBeLessThan(1200);
  });

  test('player 1 loss decreases rating (best of 5)', () => {
    const res = calculateNewElos(1300, 1250, 45, 55, false, 2, 3);
    expect(res.newRating1).toBeLessThan(1300);
    expect(res.newRating2).toBeGreaterThan(1250);
  });

  test('strict symmetry when swapping Player 1 and Player 2 (dominant win)', () => {
    // Equal ratings, dominant 2-0 (22-6)
    const p1Wins = calculateNewElos(1200, 1200, 22, 6, true, 2, 0);
    const p2Wins = calculateNewElos(1200, 1200, 6, 22, false, 0, 2);

    expect(p1Wins.ratingChange).toBe(-p2Wins.ratingChange);
    expect(p1Wins.newRating1).toBe(p2Wins.newRating2);
    expect(p1Wins.newRating2).toBe(p2Wins.newRating1);
    expect(p1Wins.pointsFactor).toBeCloseTo(p2Wins.pointsFactor, 6);
    expect(p1Wins.pointsFactor).toBeGreaterThan(1);
  });

  test('strict symmetry when swapping Player 1 and Player 2 (unequal ratings, all formats, loser scored more points)', () => {
    const cases = [
      { r1: 1370, r2: 1261, pts1: 24, pts2: 29, sets1: 2, sets2: 1 }, // winner scored fewer points
      { r1: 1120, r2: 1340, pts1: 33, pts2: 18, sets1: 3, sets2: 0 }, // upset dominant Bo5
      { r1: 1410, r2: 1190, pts1: 44, pts2: 40, sets1: 4, sets2: 3 }, // Bo7 close
      { r1: 1250, r2: 1250, pts1: 11, pts2: 2, sets1: 1, sets2: 0 },  // Bo1 dominant
      { r1: 1280, r2: 1220, pts1: 0, pts2: 0, sets1: 2, sets2: 1 },   // no point scores entered
    ];

    for (const c of cases) {
      const asP1 = calculateNewElos(c.r1, c.r2, c.pts1, c.pts2, true, c.sets1, c.sets2);
      const asP2 = calculateNewElos(c.r2, c.r1, c.pts2, c.pts1, false, c.sets2, c.sets1);

      expect(asP1.ratingChange).toBe(-asP2.ratingChange);
      expect(asP1.newRating1).toBe(asP2.newRating2);
      expect(asP1.newRating2).toBe(asP2.newRating1);
      expect(asP1.pointsFactor).toBeCloseTo(asP2.pointsFactor, 6);

      // Zero-sum invariant
      expect((asP1.newRating1 - c.r1) + (asP1.newRating2 - c.r2)).toBe(0);
      expect((asP2.newRating1 - c.r2) + (asP2.newRating2 - c.r1)).toBe(0);

      // Winner never loses ELO; loser never gains ELO
      expect(asP1.newRating1).toBeGreaterThanOrEqual(c.r1);
      expect(asP1.newRating2).toBeLessThanOrEqual(c.r2);
      expect(asP2.newRating2).toBeGreaterThanOrEqual(c.r1);
      expect(asP2.newRating1).toBeLessThanOrEqual(c.r2);
    }
  });

  test('dominant win gives strictly more ELO than narrow win regardless of P1/P2 slot', () => {
    const domP2 = calculateNewElos(1200, 1200, 4, 22, false, 0, 2);
    const closeP2 = calculateNewElos(1200, 1200, 29, 24, false, 1, 2);
    expect(domP2.newRating2 - 1200).toBeGreaterThan(closeP2.newRating2 - 1200);
  });

  test('strictly zero-sum on exact .5 rounding boundaries', () => {
    // Search across many rating pairs to guarantee zero-sum holds everywhere
    for (let diff = -400; diff <= 400; diff += 13) {
      const r1 = 1200 + diff;
      const r2 = 1200;
      const res1 = calculateNewElos(r1, r2, 22, 15, true, 2, 0);
      const res2 = calculateNewElos(r1, r2, 15, 22, false, 0, 2);
      expect((res1.newRating1 - r1) + (res1.newRating2 - r2)).toBe(0);
      expect((res2.newRating1 - r1) + (res2.newRating2 - r2)).toBe(0);
    }
  });

  test('handles string or missing point inputs safely without NaN', () => {
    const res = calculateNewElos('1200', '1200', '22', '10', true, '2', '0');
    expect(Number.isFinite(res.newRating1)).toBe(true);
    expect(Number.isFinite(res.newRating2)).toBe(true);
    expect(res.newRating1).toBeGreaterThan(1200);

    const noPts = calculateNewElos(1200, 1200, null, undefined, false, 0, 2);
    expect(Number.isFinite(noPts.newRating1)).toBe(true);
    expect(noPts.pointsFactor).toBeCloseTo(1.0, 6);
  });
});
