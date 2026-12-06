const { calculateNewElos } = require('./eloCalculator');
const database = require('../models/database');

const DEFAULT_INITIAL_ELO = 1200;

/**
 * Recompute a single match's ELO using the players' live current_elo, update the
 * match row's elo_before/after and winner columns, advance both rosters'
 * current_elo, and append elo_history rows.
 *
 * Preserves the match timestamp (`played_at || accepted_at`) on `elo_history.recorded_at`
 * when available so accepted/replayed history retains real match dates.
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

    const p1Before = Number(p1Roster.current_elo);
    const p2Before = Number(p2Roster.current_elo);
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
 * Persist a pre-computed sequence of match ELO updates, elo_history rows, and
 * final league_roster.current_elo values in minimal batched SQL queries.
 *
 * On Postgres (Neon/Vercel serverless), this turns ~850 sequential round-trips
 * for a 100-match league into ~4 queries (~100ms), avoiding serverless and
 * client HTTP timeouts.
 */
async function applyComputedChainWritesTx(tx, leagueId, matchUpdates, historyRows, rosterUpdates, options = {}) {
    const isPg = options.isPg !== undefined ? !!options.isPg : !!database.isPg;
    const CHUNK_SIZE = 100;

    // 1. Update matches table
    if (matchUpdates.length > 0) {
        if (isPg) {
            for (let i = 0; i < matchUpdates.length; i += CHUNK_SIZE) {
                const chunk = matchUpdates.slice(i, i + CHUNK_SIZE);
                const placeholders = chunk
                    .map(() => '(?::integer, ?::integer, ?::integer, ?::integer, ?::integer, ?::integer, ?::integer)')
                    .join(', ');
                const params = [];
                for (const u of chunk) {
                    params.push(
                        u.matchId,
                        u.p1Before,
                        u.p2Before,
                        u.p1After,
                        u.p2After,
                        u.winnerRosterId,
                        u.winnerUserId
                    );
                }
                await tx.run(
                    `UPDATE matches AS m
                     SET player1_elo_before = v.p1_before,
                         player2_elo_before = v.p2_before,
                         player1_elo_after  = v.p1_after,
                         player2_elo_after  = v.p2_after,
                         winner_roster_id   = v.winner_roster_id,
                         winner_id          = v.winner_id,
                         elo_applied        = TRUE,
                         elo_applied_at     = COALESCE(m.elo_applied_at, CURRENT_TIMESTAMP)
                     FROM (VALUES ${placeholders}) AS v(id, p1_before, p2_before, p1_after, p2_after, winner_roster_id, winner_id)
                     WHERE m.id = v.id`,
                    params
                );
            }
        } else {
            for (const u of matchUpdates) {
                await tx.run(
                    `UPDATE matches
                     SET player1_elo_before = ?, player2_elo_before = ?,
                         player1_elo_after  = ?, player2_elo_after  = ?,
                         winner_roster_id   = ?, winner_id          = ?,
                         elo_applied        = ?,
                         elo_applied_at     = COALESCE(elo_applied_at, CURRENT_TIMESTAMP)
                     WHERE id = ?`,
                    [
                        u.p1Before,
                        u.p2Before,
                        u.p1After,
                        u.p2After,
                        u.winnerRosterId,
                        u.winnerUserId,
                        true,
                        u.matchId,
                    ]
                );
            }
        }
    }

    // 2. Bulk-insert elo_history in exact chronological order so SERIAL/AUTOINCREMENT ids match the chain
    if (historyRows.length > 0) {
        for (let i = 0; i < historyRows.length; i += CHUNK_SIZE) {
            const chunk = historyRows.slice(i, i + CHUNK_SIZE);
            const valueTuples = [];
            const params = [];
            for (const h of chunk) {
                if (h.recordedAt) {
                    valueTuples.push('(?, ?, ?, ?, ?, ?, ?, ?)');
                    params.push(
                        h.userId,
                        leagueId,
                        h.rosterId,
                        h.matchId,
                        h.eloBefore,
                        h.eloAfter,
                        h.eloChange,
                        h.recordedAt
                    );
                } else {
                    valueTuples.push('(?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)');
                    params.push(
                        h.userId,
                        leagueId,
                        h.rosterId,
                        h.matchId,
                        h.eloBefore,
                        h.eloAfter,
                        h.eloChange
                    );
                }
            }
            await tx.run(
                `INSERT INTO elo_history (user_id, league_id, roster_id, match_id, elo_before, elo_after, elo_change, recorded_at)
                 VALUES ${valueTuples.join(', ')}`,
                params
            );
        }
    }

    // 3. Bulk-update league_roster.current_elo
    if (rosterUpdates.length > 0) {
        if (isPg) {
            for (let i = 0; i < rosterUpdates.length; i += CHUNK_SIZE) {
                const chunk = rosterUpdates.slice(i, i + CHUNK_SIZE);
                const placeholders = chunk
                    .map(() => '(?::integer, ?::integer)')
                    .join(', ');
                const params = [];
                for (const r of chunk) {
                    params.push(r.rosterId, r.elo);
                }
                params.push(leagueId);
                await tx.run(
                    `UPDATE league_roster AS lr
                     SET current_elo = v.current_elo
                     FROM (VALUES ${placeholders}) AS v(id, current_elo)
                     WHERE lr.id = v.id AND lr.league_id = ?`,
                    params
                );
            }
        } else {
            for (const r of rosterUpdates) {
                await tx.run(
                    'UPDATE league_roster SET current_elo = ? WHERE league_id = ? AND id = ?',
                    [r.elo, leagueId, r.rosterId]
                );
            }
        }
    }
}

/**
 * Consolidate a batch of unapplied accepted matches for a league inside a transaction
 * using batched writes (chains sequentially in chronological order).
 */
async function consolidateMatchesTx(tx, leagueId, matches, options = {}) {
    if (!matches || matches.length === 0) {
        return { applied: 0 };
    }

    let eligibleMatches = matches;
    if (!options.alreadyLocked) {
        // Atomically verify which matches are still unapplied inside this transaction
        const eligibleIds = new Set();
        const ID_CHUNK_SIZE = 500;
        for (let i = 0; i < matches.length; i += ID_CHUNK_SIZE) {
            const chunkIds = matches.slice(i, i + ID_CHUNK_SIZE).map((m) => m.id);
            const idPlaceholders = chunkIds.map(() => '?').join(', ');
            const unappliedRows = await tx.all(
                `SELECT id FROM matches
                 WHERE league_id = ? AND is_accepted = ? AND (elo_applied = ? OR elo_applied IS NULL)
                   AND id IN (${idPlaceholders})`,
                [leagueId, true, false, ...chunkIds]
            );
            for (const r of unappliedRows) {
                eligibleIds.add(r.id);
            }
        }
        eligibleMatches = matches.filter((m) => eligibleIds.has(m.id));
    }
    if (eligibleMatches.length === 0) {
        return { applied: 0 };
    }

    const rosterRows = await tx.all(
        'SELECT id, user_id, current_elo FROM league_roster WHERE league_id = ?',
        [leagueId]
    );
    const rosterById = new Map();
    const liveEloByKey = new Map();
    for (const r of rosterRows) {
        rosterById.set(r.id, r);
        liveEloByKey.set(`roster:${r.id}`, Number(r.current_elo));
    }

    const resolvePlayer = (rosterId, userId) => {
        if (rosterId != null && rosterById.has(rosterId)) {
            const r = rosterById.get(rosterId);
            return { key: `roster:${r.id}`, rosterId: r.id, userId: r.user_id || userId || null };
        }
        if (userId != null) {
            return { key: `user:${userId}`, rosterId: null, userId };
        }
        return { key: `orphan:${rosterId}`, rosterId: null, userId: null };
    };

    const matchUpdates = [];
    const historyRows = [];
    const touchedRosterIds = new Set();

    for (const m of eligibleMatches) {
        const p1 = resolvePlayer(m.player1_roster_id, m.player1_id);
        const p2 = resolvePlayer(m.player2_roster_id, m.player2_id);

        if (!liveEloByKey.has(p1.key)) liveEloByKey.set(p1.key, DEFAULT_INITIAL_ELO);
        if (!liveEloByKey.has(p2.key)) liveEloByKey.set(p2.key, DEFAULT_INITIAL_ELO);

        const p1Before = liveEloByKey.get(p1.key);
        const p2Before = liveEloByKey.get(p2.key);
        const didP1Win = m.player1_sets_won > m.player2_sets_won;

        const eloResult = calculateNewElos(
            p1Before,
            p2Before,
            m.player1_points_total || 0,
            m.player2_points_total || 0,
            didP1Win,
            m.player1_sets_won,
            m.player2_sets_won
        );

        const p1After = eloResult.newRating1;
        const p2After = eloResult.newRating2;
        const winnerRosterId = didP1Win ? p1.rosterId : p2.rosterId;
        const winnerUserId = didP1Win ? p1.userId : p2.userId;

        liveEloByKey.set(p1.key, p1After);
        liveEloByKey.set(p2.key, p2After);
        if (p1.rosterId != null) touchedRosterIds.add(p1.rosterId);
        if (p2.rosterId != null) touchedRosterIds.add(p2.rosterId);

        matchUpdates.push({
            matchId: m.id,
            p1Before,
            p2Before,
            p1After,
            p2After,
            winnerRosterId,
            winnerUserId,
        });

        const recordedAt = m.played_at || m.accepted_at || null;
        if (p1.rosterId != null || p1.userId != null) {
            historyRows.push({
                userId: p1.userId,
                rosterId: p1.rosterId,
                matchId: m.id,
                eloBefore: p1Before,
                eloAfter: p1After,
                eloChange: p1After - p1Before,
                recordedAt,
            });
        }
        if (p2.rosterId != null || p2.userId != null) {
            historyRows.push({
                userId: p2.userId,
                rosterId: p2.rosterId,
                matchId: m.id,
                eloBefore: p2Before,
                eloAfter: p2After,
                eloChange: p2After - p2Before,
                recordedAt,
            });
        }
    }

    const rosterUpdates = Array.from(touchedRosterIds).map((rosterId) => ({
        rosterId,
        elo: liveEloByKey.get(`roster:${rosterId}`),
    }));

    await applyComputedChainWritesTx(tx, leagueId, matchUpdates, historyRows, rosterUpdates, options);

    return { applied: eligibleMatches.length };
}

/**
 * Compute or apply a full chronological ELO chain rebuild for a league.
 *
 * Options:
 *   - excludeMatchId: match ID to omit (used when reverting a match)
 *   - includeUnappliedAccepted: if true, replays all accepted matches (used by repair/recalc);
 *     if false, replays only matches that already have elo_applied = true (used by revert)
 *   - resetBaseToDefault: if true, starts every player at DEFAULT_INITIAL_ELO (1200)
 *     instead of reading the earliest elo_history.elo_before
 *   - dryRun: if true, performs no DB writes and returns a detailed diff report
 *   - isPg: optional override for tests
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
            m.player1_id, m.player2_id,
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

    // Fetch earliest elo_history per roster/user in ONE single query (instead of N per-roster queries)
    const earliestHistoryRows = await db.all(
        `SELECT id, roster_id, user_id, elo_before
         FROM elo_history
         WHERE league_id = ?
         ORDER BY id ASC`,
        [leagueId]
    );

    const earliestByKey = new Map();
    const historyRosterIds = new Set();
    for (const row of earliestHistoryRows) {
        if (row.roster_id != null && rosterById.has(row.roster_id)) {
            historyRosterIds.add(row.roster_id);
            const k = `roster:${row.roster_id}`;
            if (!earliestByKey.has(k) && row.elo_before != null) {
                earliestByKey.set(k, Number(row.elo_before));
            }
        } else if (row.user_id != null) {
            const k = `user:${row.user_id}`;
            if (!earliestByKey.has(k) && row.elo_before != null) {
                earliestByKey.set(k, Number(row.elo_before));
            }
        }
    }

    const resolvePlayer = (rosterId, userId) => {
        if (rosterId != null && rosterById.has(rosterId)) {
            const r = rosterById.get(rosterId);
            return { key: `roster:${r.id}`, rosterId: r.id, userId: r.user_id || userId || null };
        }
        if (userId != null) {
            return { key: `user:${userId}`, rosterId: null, userId };
        }
        return { key: `orphan:${rosterId}`, rosterId: null, userId: null };
    };

    const involvedRosterIds = Array.from(new Set([
        ...matches.flatMap((m) => [m.player1_roster_id, m.player2_roster_id]),
        ...Array.from(historyRosterIds),
    ])).filter((id) => id != null && rosterById.has(id));

    const getStartingElo = (key) => {
        if (resetBaseToDefault) return DEFAULT_INITIAL_ELO;
        return earliestByKey.has(key) ? earliestByKey.get(key) : DEFAULT_INITIAL_ELO;
    };

    const liveElo = new Map();
    for (const rosterId of involvedRosterIds) {
        const key = `roster:${rosterId}`;
        liveElo.set(key, getStartingElo(key));
    }

    const matchDiffs = [];
    const matchUpdates = [];
    const historyRows = [];

    for (const m of matches) {
        const p1 = resolvePlayer(m.player1_roster_id, m.player1_id);
        const p2 = resolvePlayer(m.player2_roster_id, m.player2_id);

        if (!liveElo.has(p1.key)) liveElo.set(p1.key, getStartingElo(p1.key));
        if (!liveElo.has(p2.key)) liveElo.set(p2.key, getStartingElo(p2.key));

        const p1Before = liveElo.get(p1.key);
        const p2Before = liveElo.get(p2.key);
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
        const winnerRosterId = didP1Win ? p1.rosterId : p2.rosterId;
        const winnerUserId = didP1Win ? p1.userId : p2.userId;

        const oldP1Before = m.player1_elo_before != null ? Number(m.player1_elo_before) : null;
        const oldP2Before = m.player2_elo_before != null ? Number(m.player2_elo_before) : null;
        const oldP1After = m.player1_elo_after != null ? Number(m.player1_elo_after) : null;
        const oldP2After = m.player2_elo_after != null ? Number(m.player2_elo_after) : null;

        const changed = (
            oldP1Before !== p1Before ||
            oldP2Before !== p2Before ||
            oldP1After !== p1After ||
            oldP2After !== p2After
        );

        matchDiffs.push({
            match_id: m.id,
            played_at: m.played_at,
            player1_name: m.player1_name,
            player2_name: m.player2_name,
            score: `${m.player1_sets_won}:${m.player2_sets_won}`,
            points: `${m.player1_points_total || 0}:${m.player2_points_total || 0}`,
            old: {
                p1_before: oldP1Before,
                p1_after: oldP1After,
                p1_change: oldP1Before != null && oldP1After != null ? oldP1After - oldP1Before : null,
                p2_before: oldP2Before,
                p2_after: oldP2After,
                p2_change: oldP2Before != null && oldP2After != null ? oldP2After - oldP2Before : null,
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

        matchUpdates.push({
            matchId: m.id,
            p1Before,
            p2Before,
            p1After,
            p2After,
            winnerRosterId,
            winnerUserId,
        });

        const recordedAt = m.played_at || m.accepted_at || null;
        if (p1.rosterId != null || p1.userId != null) {
            historyRows.push({
                userId: p1.userId,
                rosterId: p1.rosterId,
                matchId: m.id,
                eloBefore: p1Before,
                eloAfter: p1After,
                eloChange: p1After - p1Before,
                recordedAt,
            });
        }
        if (p2.rosterId != null || p2.userId != null) {
            historyRows.push({
                userId: p2.userId,
                rosterId: p2.rosterId,
                matchId: m.id,
                eloBefore: p2Before,
                eloAfter: p2After,
                eloChange: p2After - p2Before,
                recordedAt,
            });
        }

        liveElo.set(p1.key, p1After);
        liveElo.set(p2.key, p2After);
    }

    const rosterDiffs = involvedRosterIds.map((rosterId) => {
        const row = rosterById.get(rosterId);
        const key = `roster:${rosterId}`;
        const oldElo = row ? Number(row.current_elo) : DEFAULT_INITIAL_ELO;
        const newElo = liveElo.get(key) ?? DEFAULT_INITIAL_ELO;
        return {
            roster_id: rosterId,
            display_name: row?.display_name || `Roster ${rosterId}`,
            starting_elo: getStartingElo(key),
            old_elo: oldElo,
            new_elo: newElo,
            diff: newElo - oldElo,
        };
    }).sort((a, b) => b.new_elo - a.new_elo);

    if (!dryRun) {
        await db.run('DELETE FROM elo_history WHERE league_id = ?', [leagueId]);

        const rosterUpdates = involvedRosterIds.map((rosterId) => ({
            rosterId,
            elo: liveElo.get(`roster:${rosterId}`) ?? DEFAULT_INITIAL_ELO,
        }));

        await applyComputedChainWritesTx(db, leagueId, matchUpdates, historyRows, rosterUpdates, options);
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
    applyComputedChainWritesTx,
    consolidateMatchesTx,
    rebuildLeagueEloChain,
};
