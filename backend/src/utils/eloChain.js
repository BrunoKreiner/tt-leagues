const { calculateNewElos } = require('./eloCalculator');

const DEFAULT_INITIAL_ELO = 1200;

/**
 * Recompute a match's ELO using the players' live current_elo, update the
 * match row's elo_before/after and winner columns, advance both rosters'
 * current_elo, and append elo_history rows.
 *
 * Preserves the match timestamp (`played_at || accepted_at`) on `elo_history.recorded_at`
 * when available so consolidated/replayed history retains real match dates.
 */
async function recomputeAndApplyMatchEloTx(tx, match) {
    const p1Roster = await tx.get(
        'SELECT id, user_id, current_elo FROM league_roster WHERE id = ?',
        [match.player1_roster_id]
    );
    const p2Roster = await tx.get(
        'SELECT id, user_id, current_elo FROM league_roster WHERE id = ?',
        [match.player2_roster_id]
    );
    if (!p1Roster || !p2Roster) {
        throw new Error(`Missing roster row(s) for match ${match.id}`);
    }

    const p1Before = p1Roster.current_elo;
    const p2Before = p2Roster.current_elo;
    const didP1Win = match.player1_sets_won > match.player2_sets_won;

    const eloResult = calculateNewElos(
        p1Before,
        p2Before,
        match.player1_points_total || 0,
        match.player2_points_total || 0,
        didP1Win,
        match.player1_sets_won,
        match.player2_sets_won
    );

    const p1After = eloResult.newRating1;
    const p2After = eloResult.newRating2;
    const p1Change = p1After - p1Before;
    const p2Change = p2After - p2Before;
    const winnerRosterId = didP1Win ? p1Roster.id : p2Roster.id;
    const winnerUserId = didP1Win ? (p1Roster.user_id || null) : (p2Roster.user_id || null);

    await tx.run(
        `UPDATE matches
         SET player1_elo_before = ?, player2_elo_before = ?,
             player1_elo_after  = ?, player2_elo_after  = ?,
             winner_roster_id   = ?, winner_id          = ?
         WHERE id = ?`,
        [p1Before, p2Before, p1After, p2After, winnerRosterId, winnerUserId, match.id]
    );

    await tx.run(
        'UPDATE league_roster SET current_elo = ? WHERE id = ?',
        [p1After, p1Roster.id]
    );
    await tx.run(
        'UPDATE league_roster SET current_elo = ? WHERE id = ?',
        [p2After, p2Roster.id]
    );

    const recordedAt = match.played_at || match.accepted_at || null;
    if (recordedAt) {
        await tx.run(
            'INSERT INTO elo_history (user_id, league_id, roster_id, match_id, elo_before, elo_after, elo_change, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [p1Roster.user_id || null, match.league_id, p1Roster.id, match.id, p1Before, p1After, p1Change, recordedAt]
        );
        await tx.run(
            'INSERT INTO elo_history (user_id, league_id, roster_id, match_id, elo_before, elo_after, elo_change, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [p2Roster.user_id || null, match.league_id, p2Roster.id, match.id, p2Before, p2After, p2Change, recordedAt]
        );
    } else {
        await tx.run(
            'INSERT INTO elo_history (user_id, league_id, roster_id, match_id, elo_before, elo_after, elo_change, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)',
            [p1Roster.user_id || null, match.league_id, p1Roster.id, match.id, p1Before, p1After, p1Change]
        );
        await tx.run(
            'INSERT INTO elo_history (user_id, league_id, roster_id, match_id, elo_before, elo_after, elo_change, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)',
            [p2Roster.user_id || null, match.league_id, p2Roster.id, match.id, p2Before, p2After, p2Change]
        );
    }

    return {
        p1UserId: p1Roster.user_id || null,
        p2UserId: p2Roster.user_id || null,
        p1Before, p1After, p1Change,
        p2Before, p2After, p2Change,
        winnerRosterId,
        winnerUserId,
    };
}

/**
 * Compute or apply a full chronological ELO chain rebuild for a league.
 *
 * Options:
 *   - excludeMatchId: match ID to omit (used when reverting a match)
 *   - includeUnappliedAccepted: if true, replays all accepted matches (used by repair/recalc);
 *     if false, replays only matches that already have elo_applied = true (used by revert)
 *   - resetBaseToDefault: if true, starts every roster member at DEFAULT_INITIAL_ELO (1200)
 *     instead of reading the earliest elo_history.elo_before
 *   - dryRun: if true, performs no DB writes and returns a detailed diff report
 */
async function rebuildLeagueEloChain(db, leagueId, options = {}) {
    const {
        excludeMatchId = null,
        includeUnappliedAccepted = true,
        resetBaseToDefault = false,
        dryRun = false,
    } = options;

    const whereParts = ['m.league_id = ?', 'm.is_accepted = ?'];
    const whereParams = [leagueId, true];
    if (!includeUnappliedAccepted) {
        whereParts.push('m.elo_applied = ?');
        whereParams.push(true);
    }
    if (excludeMatchId != null) {
        whereParts.push('m.id != ?');
        whereParams.push(excludeMatchId);
    }

    const matches = await db.all(
        `SELECT
            m.id, m.league_id,
            m.player1_roster_id, m.player2_roster_id,
            m.player1_sets_won, m.player2_sets_won,
            m.player1_points_total, m.player2_points_total,
            m.player1_elo_before, m.player2_elo_before,
            m.player1_elo_after, m.player2_elo_after,
            m.played_at, m.accepted_at, m.created_at,
            m.elo_applied, m.elo_applied_at,
            COALESCE(r1.display_name, u1.username, 'P1') as player1_name,
            COALESCE(r2.display_name, u2.username, 'P2') as player2_name
         FROM matches m
         LEFT JOIN league_roster r1 ON m.player1_roster_id = r1.id
         LEFT JOIN league_roster r2 ON m.player2_roster_id = r2.id
         LEFT JOIN users u1 ON m.player1_id = u1.id
         LEFT JOIN users u2 ON m.player2_id = u2.id
         WHERE ${whereParts.join(' AND ')}
         ORDER BY COALESCE(m.played_at, m.accepted_at, m.created_at) ASC, m.id ASC`,
        whereParams
    );

    const rosterRows = await db.all(
        'SELECT id, user_id, display_name, current_elo FROM league_roster WHERE league_id = ?',
        [leagueId]
    );
    const rosterById = new Map();
    rosterRows.forEach((r) => rosterById.set(r.id, r));

    // Include every roster member in the league that has history or appears in matches
    const historyRosterRows = await db.all(
        'SELECT DISTINCT roster_id FROM elo_history WHERE league_id = ? AND roster_id IS NOT NULL',
        [leagueId]
    );
    const involvedRosterIds = Array.from(new Set([
        ...matches.flatMap((m) => [m.player1_roster_id, m.player2_roster_id]),
        ...historyRosterRows.map((r) => r.roster_id),
    ])).filter((id) => id != null && rosterById.has(id));

    const startingElo = new Map();
    for (const rosterId of involvedRosterIds) {
        if (resetBaseToDefault) {
            startingElo.set(rosterId, DEFAULT_INITIAL_ELO);
        } else {
            // Use deterministic id ASC ordering (never unordered recorded_at alone)
            const earliest = await db.get(
                `SELECT elo_before FROM elo_history
                 WHERE league_id = ? AND roster_id = ?
                 ORDER BY id ASC LIMIT 1`,
                [leagueId, rosterId]
            );
            startingElo.set(rosterId, earliest && earliest.elo_before != null ? earliest.elo_before : DEFAULT_INITIAL_ELO);
        }
    }

    // Simulate in-memory to produce an exact diff report
    const liveElo = new Map(startingElo);
    const matchDiffs = [];
    for (const m of matches) {
        if (!liveElo.has(m.player1_roster_id)) liveElo.set(m.player1_roster_id, DEFAULT_INITIAL_ELO);
        if (!liveElo.has(m.player2_roster_id)) liveElo.set(m.player2_roster_id, DEFAULT_INITIAL_ELO);

        const p1Before = liveElo.get(m.player1_roster_id);
        const p2Before = liveElo.get(m.player2_roster_id);
        const didP1Win = m.player1_sets_won > m.player2_sets_won;
        const r = calculateNewElos(
            p1Before,
            p2Before,
            m.player1_points_total || 0,
            m.player2_points_total || 0,
            didP1Win,
            m.player1_sets_won,
            m.player2_sets_won
        );
        const p1After = r.newRating1;
        const p2After = r.newRating2;

        const changed = (
            m.player1_elo_before !== p1Before ||
            m.player2_elo_before !== p2Before ||
            m.player1_elo_after !== p1After ||
            m.player2_elo_after !== p2After
        );

        matchDiffs.push({
            match_id: m.id,
            played_at: m.played_at,
            player1_name: m.player1_name,
            player2_name: m.player2_name,
            score: `${m.player1_sets_won}:${m.player2_sets_won}`,
            points: `${m.player1_points_total || 0}:${m.player2_points_total || 0}`,
            old: {
                p1_before: m.player1_elo_before,
                p1_after: m.player1_elo_after,
                p1_change: m.player1_elo_before != null && m.player1_elo_after != null ? m.player1_elo_after - m.player1_elo_before : null,
                p2_before: m.player2_elo_before,
                p2_after: m.player2_elo_after,
                p2_change: m.player2_elo_before != null && m.player2_elo_after != null ? m.player2_elo_after - m.player2_elo_before : null,
            },
            new: {
                p1_before: p1Before,
                p1_after: p1After,
                p1_change: p1After - p1Before,
                p2_before: p2Before,
                p2_after: p2After,
                p2_change: p2After - p2Before,
            },
            changed,
        });

        liveElo.set(m.player1_roster_id, p1After);
        liveElo.set(m.player2_roster_id, p2After);
    }

    const rosterDiffs = involvedRosterIds.map((rosterId) => {
        const row = rosterById.get(rosterId);
        const oldElo = row ? row.current_elo : DEFAULT_INITIAL_ELO;
        const newElo = liveElo.get(rosterId) ?? DEFAULT_INITIAL_ELO;
        return {
            roster_id: rosterId,
            display_name: row?.display_name || `Roster ${rosterId}`,
            starting_elo: startingElo.get(rosterId) ?? DEFAULT_INITIAL_ELO,
            old_elo: oldElo,
            new_elo: newElo,
            diff: newElo - oldElo,
        };
    }).sort((a, b) => b.new_elo - a.new_elo);

    if (!dryRun) {
        // Delete existing elo_history for this league (or only affected matches if reverting)
        await db.run('DELETE FROM elo_history WHERE league_id = ?', [leagueId]);

        for (const rosterId of involvedRosterIds) {
            await db.run(
                'UPDATE league_roster SET current_elo = ? WHERE league_id = ? AND id = ?',
                [startingElo.get(rosterId), leagueId, rosterId]
            );
        }

        for (const m of matches) {
            await recomputeAndApplyMatchEloTx(db, m);
            await db.run(
                'UPDATE matches SET elo_applied = ?, elo_applied_at = COALESCE(elo_applied_at, CURRENT_TIMESTAMP) WHERE id = ?',
                [true, m.id]
            );
        }
    }

    return {
        league_id: leagueId,
        matches_replayed: matches.length,
        matches_changed: matchDiffs.filter((d) => d.changed).length,
        roster_count: involvedRosterIds.length,
        roster_diffs: rosterDiffs,
        match_diffs: matchDiffs,
    };
}

module.exports = {
    DEFAULT_INITIAL_ELO,
    recomputeAndApplyMatchEloTx,
    rebuildLeagueEloChain,
};
