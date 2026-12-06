process.env.DATABASE_PATH = ':memory:';
process.env.JWT_SECRET = 'test-secret-elo-chain';
process.env.NODE_ENV = 'test';

const request = require('supertest');
const bcrypt = require('bcryptjs');
const app = require('../src/app');
const database = require('../src/models/database');
const { generateToken } = require('../src/utils/jwt');
const { calculateNewElos } = require('../src/utils/eloCalculator');

describe('ELO chaining, history ordering, match history, and recalculation', () => {
  let adminToken;
  let aliceToken;
  let adminUser;
  let alice;
  let bob;
  let leagueId;
  let aliceRosterId;
  let bobRosterId;

  beforeAll(async () => {
    await database.initialize();

    const hash = await bcrypt.hash('password123', 4);
    adminUser = await database.get("SELECT id, username, is_admin FROM users WHERE username = 'admin'");
    adminToken = generateToken({ id: adminUser.id, username: adminUser.username, is_admin: true });

    const rAlice = await database.run(
      'INSERT INTO users (username, password_hash, first_name, last_name, email, is_admin) VALUES (?, ?, ?, ?, ?, ?)',
      ['alice_elo', hash, 'Alice', 'Test', 'alice_elo@example.com', false]
    );
    alice = { id: rAlice.id, username: 'alice_elo', is_admin: false };
    aliceToken = generateToken(alice);

    const rBob = await database.run(
      'INSERT INTO users (username, password_hash, first_name, last_name, email, is_admin) VALUES (?, ?, ?, ?, ?, ?)',
      ['bob_elo', hash, 'Bob', 'Test', 'bob_elo@example.com', false]
    );
    bob = { id: rBob.id, username: 'bob_elo', is_admin: false };

    const leagueRes = await request(app)
      .post('/api/leagues')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'ELO Audit League', is_public: true, season: '2026' });
    expect(leagueRes.statusCode).toBe(201);
    leagueId = leagueRes.body.league.id;

    // Add Alice & Bob to roster
    const aR = await database.run(
      'INSERT INTO league_roster (league_id, user_id, display_name, current_elo) VALUES (?, ?, ?, ?)',
      [leagueId, alice.id, alice.username, 1200]
    );
    aliceRosterId = aR.id;

    const bR = await database.run(
      'INSERT INTO league_roster (league_id, user_id, display_name, current_elo) VALUES (?, ?, ?, ?)',
      [leagueId, bob.id, bob.username, 1200]
    );
    bobRosterId = bR.id;
  });

  afterAll(async () => {
    await database.close();
  });

  test('batch accept chains ELOs sequentially, preserves played_at, and returns deterministic elo-history order even with identical played_at timestamps', async () => {
    const sameDay = '2026-09-23T00:00:00.000Z';

    // Record 3 matches on the exact same date: Alice wins all 3 (as P1, P2, P1)
    const m1 = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        league_id: leagueId,
        player1_roster_id: aliceRosterId,
        player2_roster_id: bobRosterId,
        player1_sets_won: 2,
        player2_sets_won: 0,
        player1_points_total: 22,
        player2_points_total: 10,
        game_type: 'best_of_3',
        played_at: sameDay,
      });
    expect(m1.statusCode).toBe(201);

    const m2 = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        league_id: leagueId,
        player1_roster_id: bobRosterId,
        player2_roster_id: aliceRosterId,
        player1_sets_won: 0,
        player2_sets_won: 2,
        player1_points_total: 10,
        player2_points_total: 22,
        game_type: 'best_of_3',
        played_at: sameDay,
      });
    expect(m2.statusCode).toBe(201);

    const m3 = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        league_id: leagueId,
        player1_roster_id: aliceRosterId,
        player2_roster_id: bobRosterId,
        player1_sets_won: 2,
        player2_sets_won: 1,
        player1_points_total: 31,
        player2_points_total: 25,
        game_type: 'best_of_3',
        played_at: sameDay,
      });
    expect(m3.statusCode).toBe(201);

    // Accept all pending in a single batch
    const acceptRes = await request(app)
      .post(`/api/matches/leagues/${leagueId}/accept-all`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.body.accepted).toBe(3);

    // Expected manual chain
    const e1 = calculateNewElos(1200, 1200, 22, 10, true, 2, 0);
    const e2 = calculateNewElos(e1.newRating2, e1.newRating1, 10, 22, false, 0, 2);
    const e3 = calculateNewElos(e2.newRating2, e2.newRating1, 31, 25, true, 2, 1);

    // Verify user elo-history is strictly newest-first (eh.id DESC) and monotonically increasing when reversed
    const histRes = await request(app)
      .get(`/api/users/${alice.id}/elo-history?league_id=${leagueId}&limit=10`);
    expect(histRes.statusCode).toBe(200);
    expect(histRes.body.items).toHaveLength(3);

    const newestFirst = histRes.body.items;
    expect(newestFirst[0].match_id).toBe(m3.body.match.id);
    expect(newestFirst[1].match_id).toBe(m2.body.match.id);
    expect(newestFirst[2].match_id).toBe(m1.body.match.id);

    // Verify exact chaining: match1.after === match2.before && match2.after === match3.before
    const oldestFirst = [...newestFirst].reverse();
    expect(oldestFirst[0].elo_before).toBe(1200);
    expect(oldestFirst[0].elo_after).toBe(e1.newRating1);
    expect(oldestFirst[1].elo_before).toBe(e1.newRating1);
    expect(oldestFirst[1].elo_after).toBe(e2.newRating2);
    expect(oldestFirst[2].elo_before).toBe(e2.newRating2);
    expect(oldestFirst[2].elo_after).toBe(e3.newRating1);

    // Verify played_at preserved on recorded_at
    expect(oldestFirst[0].recorded_at).toBe(sameDay);

    // Verify roster elo-history returns identical deterministic order
    const rosterHistRes = await request(app)
      .get(`/api/leagues/${leagueId}/roster/${aliceRosterId}/elo-history?limit=10`);
    expect(rosterHistRes.statusCode).toBe(200);
    expect(rosterHistRes.body.items.map((i) => i.match_id)).toEqual([
      m3.body.match.id,
      m2.body.match.id,
      m1.body.match.id,
    ]);

    // Verify elo-timeline returns exact ascending chain order
    const timelineRes = await request(app)
      .get(`/api/leagues/${leagueId}/elo-timeline?roster_ids=${aliceRosterId}&limit=10`);
    expect(timelineRes.statusCode).toBe(200);
    expect(timelineRes.body.items[0].history.map((h) => h.match_id)).toEqual([
      m1.body.match.id,
      m2.body.match.id,
      m3.body.match.id,
    ]);

    // Verify league matches endpoint returns newest-first deterministically on same-day played_at
    const leagueMatchesRes = await request(app)
      .get(`/api/leagues/${leagueId}/matches?limit=10`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(leagueMatchesRes.statusCode).toBe(200);
    expect(leagueMatchesRes.body.matches.map((m) => m.id)).toEqual([
      m3.body.match.id,
      m2.body.match.id,
      m1.body.match.id,
    ]);

    // Verify GET /api/matches?mine=true hides other players' matches from admin
    const adminMineRes = await request(app)
      .get('/api/matches?status=accepted&mine=true')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminMineRes.statusCode).toBe(200);
    expect(adminMineRes.body.matches).toHaveLength(0);

    const aliceMineRes = await request(app)
      .get('/api/matches?status=accepted&mine=true')
      .set('Authorization', `Bearer ${aliceToken}`);
    expect(aliceMineRes.statusCode).toBe(200);
    expect(aliceMineRes.body.matches).toHaveLength(3);
  });

  test('recalculate-elo dry_run detects corrupted stored ELOs and apply repairs them', async () => {
    // Deliberately corrupt Alice's current_elo and one match's stored ELO (simulating legacy bug)
    await database.run(
      'UPDATE league_roster SET current_elo = 999 WHERE id = ?',
      [aliceRosterId]
    );
    await database.run(
      'UPDATE matches SET player1_elo_after = 999 WHERE league_id = ?',
      [leagueId]
    );

    // Dry run should report diffs without modifying DB
    const dryRes = await request(app)
      .post(`/api/matches/leagues/${leagueId}/recalculate-elo?dry_run=true`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(dryRes.statusCode).toBe(200);
    expect(dryRes.body.dry_run).toBe(true);
    expect(dryRes.body.matches_changed).toBe(3);
    const aliceStillCorrupt = await database.get('SELECT current_elo FROM league_roster WHERE id = ?', [aliceRosterId]);
    expect(aliceStillCorrupt.current_elo).toBe(999);

    // Actual recalculate should repair everything
    const applyRes = await request(app)
      .post(`/api/matches/leagues/${leagueId}/recalculate-elo?dry_run=false`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(applyRes.statusCode).toBe(200);
    expect(applyRes.body.dry_run).toBe(false);
    expect(applyRes.body.matches_replayed).toBe(3);

    const aliceFixed = await database.get('SELECT current_elo FROM league_roster WHERE id = ?', [aliceRosterId]);
    expect(aliceFixed.current_elo).toBeGreaterThan(1240);
  });

  test('assigning a placeholder roster backfills match user_ids so leaderboard W/L and elo-history remain intact', async () => {
    const hash = await bcrypt.hash('password123', 4);
    const rCharlie = await database.run(
      'INSERT INTO users (username, password_hash, first_name, last_name, email, is_admin) VALUES (?, ?, ?, ?, ?, ?)',
      ['charlie_elo', hash, 'Charlie', 'Test', 'charlie_elo@example.com', false]
    );
    const charlieId = rCharlie.id;

    // Create placeholder
    const phRes = await request(app)
      .post(`/api/leagues/${leagueId}/roster`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ display_name: 'Placeholder Charlie' });
    expect(phRes.statusCode).toBe(201);
    const phRosterId = phRes.body.roster.roster_id;

    // Record and accept a win for placeholder over Bob
    const mRes = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        league_id: leagueId,
        player1_roster_id: phRosterId,
        player2_roster_id: bobRosterId,
        player1_sets_won: 2,
        player2_sets_won: 0,
        player1_points_total: 22,
        player2_points_total: 12,
        game_type: 'best_of_3',
      });
    expect(mRes.statusCode).toBe(201);
    const acceptRes = await request(app)
      .post(`/api/matches/${mRes.body.match.id}/accept`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(acceptRes.statusCode).toBe(200);

    // Assign placeholder to Charlie
    const assignRes = await request(app)
      .post(`/api/leagues/${leagueId}/roster/${phRosterId}/assign`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ user_id: charlieId });
    expect(assignRes.statusCode).toBe(200);

    // Leaderboard must show 1 match played, 1 won, 100% win rate for Charlie
    const lbRes = await request(app).get(`/api/leagues/${leagueId}/leaderboard`);
    expect(lbRes.statusCode).toBe(200);
    const charlieRow = lbRes.body.leaderboard.find((p) => p.roster_id === phRosterId);
    expect(charlieRow).toBeDefined();
    expect(charlieRow.matches_played).toBe(1);
    expect(charlieRow.matches_won).toBe(1);
    expect(charlieRow.win_rate).toBe(100);
    expect(typeof lbRes.body.pagination.total).toBe('number');
    expect(lbRes.body.pagination.total).toBeGreaterThanOrEqual(3);

    // User ELO history must show result 'W' and correct sets
    const histRes = await request(app).get(`/api/users/${charlieId}/elo-history?league_id=${leagueId}`);
    expect(histRes.statusCode).toBe(200);
    expect(histRes.body.items).toHaveLength(1);
    expect(histRes.body.items[0].result).toBe('W');
    expect(histRes.body.items[0].user_sets_won).toBe(2);
    expect(histRes.body.items[0].opponent_sets_won).toBe(0);
  });

  test('reverting a match removes it and cleanly rebuilds remaining ELOs', async () => {
    const beforeMatches = await database.all(
      'SELECT id FROM matches WHERE league_id = ? AND is_accepted = 1 ORDER BY id ASC',
      [leagueId]
    );
    const targetMatchId = beforeMatches[0].id;

    const revertRes = await request(app)
      .delete(`/api/matches/${targetMatchId}/revert`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(revertRes.statusCode).toBe(200);
    expect(revertRes.body.deleted_match_id).toBe(targetMatchId);
    expect(revertRes.body.recalculated_matches).toBe(beforeMatches.length - 1);

    // Ensure Alice's history chain still starts at 1200 and chains cleanly without gaps
    const histRes = await request(app).get(`/api/users/${alice.id}/elo-history?league_id=${leagueId}`);
    expect(histRes.statusCode).toBe(200);
    const asc = [...histRes.body.items].reverse();
    expect(asc[0].elo_before).toBe(1200);
    for (let i = 1; i < asc.length; i++) {
      expect(asc[i].elo_before).toBe(asc[i - 1].elo_after);
    }
  });

  test('weekly consolidation applies all pending accepted matches in chronological order and is idempotent', async () => {
    const weeklyLeagueRes = await request(app)
      .post('/api/leagues')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Weekly Consolidation League', is_public: true });
    expect(weeklyLeagueRes.statusCode).toBe(201);
    const weeklyLeagueId = weeklyLeagueRes.body.league.id;

    const modeRes = await request(app)
      .put(`/api/leagues/${weeklyLeagueId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ elo_update_mode: 'weekly' });
    expect(modeRes.statusCode).toBe(200);

    const r1 = await database.run(
      'INSERT INTO league_roster (league_id, user_id, display_name, current_elo) VALUES (?, ?, ?, ?)',
      [weeklyLeagueId, alice.id, 'Alice', 1200]
    );
    const r2 = await database.run(
      'INSERT INTO league_roster (league_id, user_id, display_name, current_elo) VALUES (?, ?, ?, ?)',
      [weeklyLeagueId, bob.id, 'Bob', 1200]
    );

    // Record 2 matches with explicit chronological dates and accept them (deferred)
    const m1 = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        league_id: weeklyLeagueId,
        player1_roster_id: r1.id,
        player2_roster_id: r2.id,
        player1_sets_won: 2,
        player2_sets_won: 0,
        player1_points_total: 22,
        player2_points_total: 10,
        game_type: 'best_of_3',
        played_at: '2026-10-01T10:00:00.000Z',
      });
    expect(m1.statusCode).toBe(201);

    const m2 = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        league_id: weeklyLeagueId,
        player1_roster_id: r1.id,
        player2_roster_id: r2.id,
        player1_sets_won: 2,
        player2_sets_won: 1,
        player1_points_total: 31,
        player2_points_total: 25,
        game_type: 'best_of_3',
        played_at: '2026-10-08T10:00:00.000Z',
      });
    expect(m2.statusCode).toBe(201);

    const acceptAllRes = await request(app)
      .post(`/api/matches/leagues/${weeklyLeagueId}/accept-all`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(acceptAllRes.statusCode).toBe(200);
    expect(acceptAllRes.body.accepted).toBe(2);

    // Before consolidation, current_elo must still be 1200
    const beforeRow = await database.get('SELECT current_elo FROM league_roster WHERE id = ?', [r1.id]);
    expect(beforeRow.current_elo).toBe(1200);

    // Consolidate all weekly matches at once
    const consRes = await request(app)
      .post(`/api/matches/leagues/${weeklyLeagueId}/consolidate`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(consRes.statusCode).toBe(200);
    expect(consRes.body.applied).toBe(2);

    // Expected sequential chain
    const e1 = calculateNewElos(1200, 1200, 22, 10, true, 2, 0);
    const e2 = calculateNewElos(e1.newRating1, e1.newRating2, 31, 25, true, 2, 1);

    const afterR1 = await database.get('SELECT current_elo FROM league_roster WHERE id = ?', [r1.id]);
    const afterR2 = await database.get('SELECT current_elo FROM league_roster WHERE id = ?', [r2.id]);
    expect(afterR1.current_elo).toBe(e2.newRating1);
    expect(afterR2.current_elo).toBe(e2.newRating2);

    // Calling consolidate again should report nothing left to consolidate
    const consAgainRes = await request(app)
      .post(`/api/matches/leagues/${weeklyLeagueId}/consolidate`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(consAgainRes.statusCode).toBe(400);
  });

  test('recalculate-elo succeeds even if a player from an older match has no active roster row', async () => {
    const leaveLeagueRes = await request(app)
      .post('/api/leagues')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Left Player League', is_public: true });
    expect(leaveLeagueRes.statusCode).toBe(201);
    const leaveLeagueId = leaveLeagueRes.body.league.id;

    const rAlice = await database.run(
      'INSERT INTO league_roster (league_id, user_id, display_name, current_elo) VALUES (?, ?, ?, ?)',
      [leaveLeagueId, alice.id, 'Alice', 1200]
    );
    const rBob = await database.run(
      'INSERT INTO league_roster (league_id, user_id, display_name, current_elo) VALUES (?, ?, ?, ?)',
      [leaveLeagueId, bob.id, 'Bob', 1200]
    );

    const mRes = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        league_id: leaveLeagueId,
        player1_roster_id: rAlice.id,
        player2_roster_id: rBob.id,
        player1_sets_won: 2,
        player2_sets_won: 0,
        player1_points_total: 22,
        player2_points_total: 12,
        game_type: 'best_of_3',
      });
    expect(mRes.statusCode).toBe(201);
    const acceptRes = await request(app)
      .post(`/api/matches/${mRes.body.match.id}/accept`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(acceptRes.statusCode).toBe(200);

    // Simulate legacy/left-player match where player2 has no active league_roster row
    await database.run('UPDATE matches SET player2_roster_id = NULL WHERE id = ?', [mRes.body.match.id]);
    await database.run('UPDATE elo_history SET roster_id = NULL WHERE roster_id = ?', [rBob.id]);
    await database.run('DELETE FROM league_roster WHERE id = ?', [rBob.id]);
    await database.run('UPDATE league_roster SET current_elo = 999 WHERE id = ?', [rAlice.id]);

    const applyRes = await request(app)
      .post(`/api/matches/leagues/${leaveLeagueId}/recalculate-elo?dry_run=false&reset_base=true`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(applyRes.statusCode).toBe(200);
    expect(applyRes.body.matches_replayed).toBe(1);

    const expected = calculateNewElos(1200, 1200, 22, 12, true, 2, 0);
    const aliceRow = await database.get('SELECT current_elo FROM league_roster WHERE id = ?', [rAlice.id]);
    expect(aliceRow.current_elo).toBe(expected.newRating1);
  });

  test('rebuildLeagueEloChain batches Postgres writes into minimal SQL queries for 106 matches', async () => {
    const { rebuildLeagueEloChain } = require('../src/utils/eloChain');

    const rosterRows = Array.from({ length: 16 }, (_, idx) => ({
      id: idx + 1,
      user_id: idx < 12 ? idx + 100 : null, // mix of real users and placeholders (null user_id)
      display_name: `Player ${idx + 1}`,
      current_elo: 1200,
    }));

    const matches = Array.from({ length: 106 }, (_, idx) => {
      const p1 = rosterRows[idx % 16];
      const p2 = rosterRows[(idx + 3) % 16];
      return {
        id: idx + 1,
        league_id: 4,
        player1_id: p1.user_id,
        player2_id: p2.user_id,
        player1_roster_id: p1.id,
        player2_roster_id: p2.id,
        player1_sets_won: idx % 2 === 0 ? 2 : 1,
        player2_sets_won: idx % 2 === 0 ? 1 : 2,
        player1_points_total: 25,
        player2_points_total: 22,
        player1_elo_before: 1200,
        player2_elo_before: 1200,
        player1_elo_after: 1200,
        player2_elo_after: 1200,
        played_at: idx % 10 === 0 ? null : new Date(Date.UTC(2026, 0, 1 + idx)).toISOString(),
        accepted_at: null,
        created_at: new Date(Date.UTC(2026, 0, 1 + idx)).toISOString(),
        elo_applied: true,
        elo_applied_at: null,
        player1_name: p1.display_name,
        player2_name: p2.display_name,
      };
    });

    const runCalls = [];
    const mockTx = {
      all: jest.fn(async (sql) => {
        if (sql.includes('FROM matches m')) return matches;
        if (sql.includes('FROM league_roster')) return rosterRows;
        if (sql.includes('FROM elo_history')) return [];
        return [];
      }),
      run: jest.fn(async (sql, params = []) => {
        // Every SQL query must have exact placeholder count matching params length
        const placeholderCount = (sql.match(/\?/g) || []).length;
        expect(placeholderCount).toBe(params.length);
        runCalls.push({ sql, params });
        return { changes: 1 };
      }),
    };

    const report = await rebuildLeagueEloChain(mockTx, 4, {
      includeUnappliedAccepted: true,
      resetBaseToDefault: true,
      dryRun: false,
      isPg: true,
    });

    expect(report.matches_replayed).toBe(106);
    // Expected batched writes for 106 matches (CHUNK_SIZE=100):
    // 1 DELETE elo_history + 2 UPDATE matches + 3 INSERT elo_history (212 rows) + 1 UPDATE league_roster = 7 queries!
    expect(runCalls.length).toBeLessThanOrEqual(8);
    expect(runCalls[0].sql).toMatch(/^DELETE FROM elo_history/i);
    expect(runCalls.some((c) => c.sql.includes('UPDATE matches AS m') && c.sql.includes('?::integer'))).toBe(true);
    expect(runCalls.some((c) => c.sql.includes('INSERT INTO elo_history'))).toBe(true);
    expect(runCalls.some((c) => c.sql.includes('UPDATE league_roster AS lr') && c.sql.includes('?::integer'))).toBe(true);
  });

  test('placeholder roster endpoints prevent duplicate names, allow rename, and allow safe delete only when 0 matches exist', async () => {
    // Create a placeholder
    const createRes = await request(app)
      .post(`/api/leagues/${leagueId}/roster`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ display_name: 'TempPlayer' });
    expect(createRes.statusCode).toBe(201);
    const tempRosterId = createRes.body.roster.roster_id;

    // Duplicate name (case-insensitive) should be rejected with 409
    const dupRes = await request(app)
      .post(`/api/leagues/${leagueId}/roster`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ display_name: '  tempplayer  ' });
    expect(dupRes.statusCode).toBe(409);

    // Rename placeholder succeeds
    const renameRes = await request(app)
      .put(`/api/leagues/${leagueId}/roster/${tempRosterId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ display_name: 'TempPlayerRenamed' });
    expect(renameRes.statusCode).toBe(200);
    expect(renameRes.body.roster.display_name).toBe('TempPlayerRenamed');

    // Rename to an existing member's name is rejected with 409
    const renameDupRes = await request(app)
      .put(`/api/leagues/${leagueId}/roster/${tempRosterId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ display_name: alice.username });
    expect(renameDupRes.statusCode).toBe(409);

    // Delete placeholder with 0 matches succeeds
    const delRes = await request(app)
      .delete(`/api/leagues/${leagueId}/roster/${tempRosterId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delRes.statusCode).toBe(200);

    // Create another placeholder, play a match with it, and verify delete is blocked (400)
    const create2Res = await request(app)
      .post(`/api/leagues/${leagueId}/roster`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ display_name: 'MatchedPlaceholder' });
    expect(create2Res.statusCode).toBe(201);
    const matchedRosterId = create2Res.body.roster.roster_id;

    const matchRes = await request(app)
      .post('/api/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        league_id: leagueId,
        player1_roster_id: matchedRosterId,
        player2_roster_id: bobRosterId,
        player1_sets_won: 2,
        player2_sets_won: 0,
        player1_points_total: 22,
        player2_points_total: 10,
        game_type: 'best_of_3',
      });
    expect(matchRes.statusCode).toBe(201);

    const blockedDelRes = await request(app)
      .delete(`/api/leagues/${leagueId}/roster/${matchedRosterId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(blockedDelRes.statusCode).toBe(400);
  });
});
