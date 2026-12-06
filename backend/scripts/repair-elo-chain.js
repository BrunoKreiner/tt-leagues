#!/usr/bin/env node
/*
 Repair tool: rebuild elo_history and league_roster.current_elo so that every
 match uses the fixed symmetric ELO formula and forms an exact chronological chain.

 What this does, per league:
   1. Replay all is_accepted=true matches in chronological order
      (COALESCE(played_at, accepted_at, created_at) ASC, id ASC).
   2. Determine each roster's starting ELO from earliest elo_history (id ASC)
      or 1200 when --reset-base-1200 is passed (or when no history exists).
   3. In --dry-run mode, prints a per-match diff of every match whose ELO
      changes and a before/after summary per player without writing to the DB.
   4. Otherwise, atomically deletes elo_history for the league, resets roster
      starting ELOs, replays all accepted matches preserving each match's
      played_at timestamp on elo_history.recorded_at, syncs winner_roster_id
      and winner_id, and marks the league snapshot dirty.

 Usage:
   node backend/scripts/repair-elo-chain.js                       # all leagues
   node backend/scripts/repair-elo-chain.js --league 3            # one league
   node backend/scripts/repair-elo-chain.js --league 3 --dry-run  # inspect diffs only
   node backend/scripts/repair-elo-chain.js --reset-base-1200     # force 1200 starting ELO
*/

require('dotenv').config();

const database = require('../src/models/database');
const { rebuildLeagueEloChain } = require('../src/utils/eloChain');
const { markLeagueSnapshotDirty } = require('../src/utils/leagueSnapshots');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const resetBaseToDefault = args.includes('--reset-base-1200');
const leagueIdx = args.indexOf('--league');
const onlyLeagueId = leagueIdx >= 0 ? parseInt(args[leagueIdx + 1], 10) : null;

async function repairLeague(leagueId) {
    const league = await database.get('SELECT id, name FROM leagues WHERE id = ?', [leagueId]);
    if (!league) {
        console.warn(`League ${leagueId} not found, skipping.`);
        return { leagueId, skipped: true };
    }

    const report = dryRun
        ? await rebuildLeagueEloChain(database, leagueId, {
              includeUnappliedAccepted: true,
              resetBaseToDefault,
              dryRun: true,
          })
        : await database.withTransaction(async (tx) => {
              return rebuildLeagueEloChain(tx, leagueId, {
                  includeUnappliedAccepted: true,
                  resetBaseToDefault,
                  dryRun: false,
              });
          });

    if (report.matches_replayed === 0) {
        console.log(`[league ${leagueId} "${league.name}"] no accepted matches, nothing to repair.`);
        return report;
    }

    console.log(
        `[league ${leagueId} "${league.name}"] replayed ${report.matches_replayed} match(es) across ${report.roster_count} roster(s); ` +
        `${report.matches_changed} match(es) changed${dryRun ? ' (dry-run)' : ''}`
    );

    const changedMatches = report.match_diffs.filter((d) => d.changed);
    if (changedMatches.length > 0) {
        console.log('  Changed matches:');
        for (const d of changedMatches) {
            console.log(
                `    #${d.match_id} (${d.played_at || 'no-date'}) ${d.player1_name} ${d.score} ${d.player2_name} [pts ${d.points}]: ` +
                `OLD ${d.old.p1_before}->${d.old.p1_after} (${d.old.p1_change >= 0 ? '+' : ''}${d.old.p1_change}) / ` +
                `${d.old.p2_before}->${d.old.p2_after} (${d.old.p2_change >= 0 ? '+' : ''}${d.old.p2_change})  ==>  ` +
                `NEW ${d.new.p1_before}->${d.new.p1_after} (${d.new.p1_change >= 0 ? '+' : ''}${d.new.p1_change}) / ` +
                `${d.new.p2_before}->${d.new.p2_after} (${d.new.p2_change >= 0 ? '+' : ''}${d.new.p2_change})`
            );
        }
    }

    console.log('  Player ELO summary:');
    for (const r of report.roster_diffs) {
        const diffStr = r.diff === 0 ? '0' : `${r.diff > 0 ? '+' : ''}${r.diff}`;
        console.log(`    ${r.display_name} (roster ${r.roster_id}): ${r.old_elo} -> ${r.new_elo} (${diffStr})`);
    }

    if (!dryRun) {
        await markLeagueSnapshotDirty(leagueId);
        console.log(`[league ${leagueId} "${league.name}"] repaired.`);
    }

    return report;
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
