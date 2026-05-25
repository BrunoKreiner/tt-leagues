#!/usr/bin/env node
/*
 Repair tool: rebuild elo_history and league_roster.current_elo so that the
 per-match elo_before/elo_after values form a correct chain.

 Bug being repaired: elo_before/elo_after were locked in at match-creation time
 against the player's then-current ELO and never re-chained on acceptance.
 When several matches were pending simultaneously and accepted in a batch,
 successive matches all started from the same baseline ELO instead of from the
 previous match's elo_after, leaving elo_history bouncy and current_elo
 dependent on whichever match happened to be applied last.

 What this does, per league:
   1. Find every roster's "true" starting ELO from the earliest elo_history row
      (falls back to 1200 if a roster has no history).
   2. Delete elo_history rows for that league.
   3. Reset every involved roster's current_elo to its starting ELO.
   4. Replay all is_accepted=true matches in chronological order
      (COALESCE(played_at, accepted_at, created_at) ASC, id ASC), recomputing
      each match's elo_before/after using the players' live current_elo, then
      writing chained elo_history rows.
   5. Recompute winner_roster_id from sets (no change unless previously wrong).
   6. Pending (not-yet-accepted) matches are untouched — they'll be chained
      correctly on acceptance by the patched accept code.

 Usage:
   node backend/scripts/repair-elo-chain.js                  # all leagues
   node backend/scripts/repair-elo-chain.js --league 3       # one league
   node backend/scripts/repair-elo-chain.js --dry-run        # log only
*/

require('dotenv').config();

const database = require('../src/models/database');
const { calculateNewElos } = require('../src/utils/eloCalculator');
const { markLeagueSnapshotDirty } = require('../src/utils/leagueSnapshots');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const leagueIdx = args.indexOf('--league');
const onlyLeagueId = leagueIdx >= 0 ? parseInt(args[leagueIdx + 1], 10) : null;

const DEFAULT_INITIAL_ELO = 1200;

async function repairLeague(leagueId) {
    const league = await database.get('SELECT id, name FROM leagues WHERE id = ?', [leagueId]);
    if (!league) {
        console.warn(`League ${leagueId} not found, skipping.`);
        return { leagueId, skipped: true };
    }

    const matches = await database.all(
        `SELECT id, player1_roster_id, player2_roster_id,
                player1_sets_won, player2_sets_won,
                player1_points_total, player2_points_total
         FROM matches
         WHERE league_id = ? AND is_accepted = ?
         ORDER BY COALESCE(played_at, accepted_at, created_at) ASC, id ASC`,
        [leagueId, true]
    );

    if (matches.length === 0) {
        console.log(`[league ${leagueId} "${league.name}"] no accepted matches, nothing to repair.`);
        return { leagueId, matches: 0 };
    }

    const rosterIds = Array.from(new Set(
        matches.flatMap((m) => [m.player1_roster_id, m.player2_roster_id])
    )).filter((id) => id != null);

    const startingElo = new Map();
    for (const rosterId of rosterIds) {
        const earliest = await database.get(
            `SELECT elo_before FROM elo_history
             WHERE league_id = ? AND roster_id = ?
             ORDER BY recorded_at ASC, id ASC LIMIT 1`,
            [leagueId, rosterId]
        );
        startingElo.set(rosterId, earliest ? earliest.elo_before : DEFAULT_INITIAL_ELO);
    }

    console.log(`[league ${leagueId} "${league.name}"] replaying ${matches.length} match(es) across ${rosterIds.length} roster(s)${dryRun ? ' (dry-run)' : ''}`);

    if (dryRun) {
        const liveElo = new Map(startingElo);
        for (const m of matches) {
            const p1Before = liveElo.get(m.player1_roster_id);
            const p2Before = liveElo.get(m.player2_roster_id);
            const didP1Win = m.player1_sets_won > m.player2_sets_won;
            const r = calculateNewElos(
                p1Before, p2Before,
                m.player1_points_total || 0, m.player2_points_total || 0,
                didP1Win, m.player1_sets_won, m.player2_sets_won
            );
            liveElo.set(m.player1_roster_id, r.newRating1);
            liveElo.set(m.player2_roster_id, r.newRating2);
        }
        for (const rosterId of rosterIds) {
            console.log(`    roster ${rosterId}: ${startingElo.get(rosterId)} -> ${liveElo.get(rosterId)}`);
        }
        return { leagueId, matches: matches.length };
    }

    await database.withTransaction(async (tx) => {
        await tx.run('DELETE FROM elo_history WHERE league_id = ?', [leagueId]);

        for (const rosterId of rosterIds) {
            await tx.run(
                'UPDATE league_roster SET current_elo = ? WHERE league_id = ? AND id = ?',
                [startingElo.get(rosterId), leagueId, rosterId]
            );
        }

        for (const m of matches) {
            const p1Roster = await tx.get(
                'SELECT id, user_id, current_elo FROM league_roster WHERE id = ?',
                [m.player1_roster_id]
            );
            const p2Roster = await tx.get(
                'SELECT id, user_id, current_elo FROM league_roster WHERE id = ?',
                [m.player2_roster_id]
            );
            if (!p1Roster || !p2Roster) {
                throw new Error(`Missing roster row(s) while repairing match ${m.id}`);
            }

            const p1Before = p1Roster.current_elo;
            const p2Before = p2Roster.current_elo;
            const didP1Win = m.player1_sets_won > m.player2_sets_won;
            const r = calculateNewElos(
                p1Before, p2Before,
                m.player1_points_total || 0, m.player2_points_total || 0,
                didP1Win, m.player1_sets_won, m.player2_sets_won
            );
            const p1After = r.newRating1;
            const p2After = r.newRating2;
            const winnerRosterId = didP1Win ? p1Roster.id : p2Roster.id;

            await tx.run(
                `UPDATE matches
                 SET player1_elo_before = ?, player2_elo_before = ?,
                     player1_elo_after  = ?, player2_elo_after  = ?,
                     winner_roster_id   = ?,
                     elo_applied        = ?,
                     elo_applied_at     = CURRENT_TIMESTAMP
                 WHERE id = ?`,
                [p1Before, p2Before, p1After, p2After, winnerRosterId, true, m.id]
            );

            await tx.run('UPDATE league_roster SET current_elo = ? WHERE id = ?', [p1After, p1Roster.id]);
            await tx.run('UPDATE league_roster SET current_elo = ? WHERE id = ?', [p2After, p2Roster.id]);

            await tx.run(
                'INSERT INTO elo_history (user_id, league_id, roster_id, match_id, elo_before, elo_after, elo_change, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)',
                [p1Roster.user_id || null, leagueId, p1Roster.id, m.id, p1Before, p1After, p1After - p1Before]
            );
            await tx.run(
                'INSERT INTO elo_history (user_id, league_id, roster_id, match_id, elo_before, elo_after, elo_change, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)',
                [p2Roster.user_id || null, leagueId, p2Roster.id, m.id, p2Before, p2After, p2After - p2Before]
            );
        }
    });

    await markLeagueSnapshotDirty(leagueId);
    console.log(`[league ${leagueId} "${league.name}"] repaired.`);
    return { leagueId, matches: matches.length };
}

(async () => {
    await database.connect();
    try {
        let leagueIds;
        if (onlyLeagueId) {
            leagueIds = [onlyLeagueId];
        } else {
            const rows = await database.all('SELECT id FROM leagues ORDER BY id ASC');
            leagueIds = rows.map((r) => r.id);
        }

        for (const id of leagueIds) {
            try {
                await repairLeague(id);
            } catch (err) {
                console.error(`Failed to repair league ${id}:`, err.message);
                console.error(err.stack);
            }
        }
        console.log(dryRun ? 'Dry run complete.' : 'Repair complete.');
    } finally {
        if (typeof database.close === 'function') {
            await database.close();
        }
        process.exit(0);
    }
})();
