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
});
