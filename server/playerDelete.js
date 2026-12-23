// Full player deletion. Must clear every dependent table explicitly: the
// team/tournament tables (roster_memberships, event_rosters,
// player_game_appearances) have no ON DELETE CASCADE, so deleting the
// players row alone aborts on their foreign keys.
//
// Order: leaf tables first (stat_entries via games, sessions via accounts),
// then the direct player_id references, then the player. One transaction for
// the whole id list — a failure on any id rolls back everything.
export function deletePlayers(db, ids) {
  const run = db.transaction(list => {
    let deleted = 0;
    for (const id of list) {
      db.prepare('DELETE FROM stat_entries WHERE game_id IN (SELECT id FROM games WHERE player_id = ?)').run(id);
      db.prepare('DELETE FROM published_batted_balls WHERE player_id = ?').run(id);
      db.prepare('DELETE FROM games WHERE player_id = ?').run(id);
      db.prepare('DELETE FROM player_game_appearances WHERE player_id = ?').run(id);
      db.prepare('DELETE FROM event_rosters WHERE player_id = ?').run(id);
      db.prepare('DELETE FROM roster_memberships WHERE player_id = ?').run(id);
      db.prepare('DELETE FROM player_ratings WHERE player_id = ?').run(id);
      db.prepare('DELETE FROM invites WHERE player_id = ?').run(id);
      // A login that also covers a sibling opens on them instead; one that
      // covered only this player goes with them.
      db.prepare('DELETE FROM player_user_players WHERE player_id = ?').run(id);
      db.prepare('UPDATE player_sessions SET player_id = NULL WHERE player_id = ?').run(id);
      for (const login of db.prepare('SELECT id FROM player_users WHERE player_id = ?').all(id)) {
        const next = db.prepare('SELECT player_id FROM player_user_players WHERE player_user_id = ? ORDER BY created_at, player_id LIMIT 1').get(login.id);
        if (next) { db.prepare('UPDATE player_users SET player_id = ? WHERE id = ?').run(next.player_id, login.id); continue; }
        db.prepare('DELETE FROM player_sessions WHERE player_user_id = ?').run(login.id);
        db.prepare('DELETE FROM player_users WHERE id = ?').run(login.id);
      }

      // Command (Phase 1) added three more player references. Without these
      // the delete aborts on a foreign key for any athlete who has been
      // through the analysis pipeline.
      //
      // Results and attempts are per-player and go with them. Radar readings
      // are not: a reading is evidence that something was captured, owned by
      // the job, so it is unlinked back to 'unmatched' rather than destroyed
      // — deleting a player must not silently discard captured measurements
      // from a game.
      db.prepare('DELETE FROM cmd_metric_results WHERE player_id = ?').run(id);
      db.prepare('DELETE FROM cmd_measurements WHERE event_id IN (SELECT id FROM cmd_events WHERE player_id = ?)').run(id);
      db.prepare('DELETE FROM cmd_events WHERE player_id = ?').run(id);
      db.prepare("UPDATE cmd_radar_readings SET player_id = NULL, status = 'unmatched' WHERE player_id = ?").run(id);

      deleted += db.prepare('DELETE FROM players WHERE id = ?').run(id).changes;
    }
    return deleted;
  });
  return run(ids);
}
