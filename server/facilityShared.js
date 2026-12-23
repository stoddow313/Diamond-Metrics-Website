// Facility reads and the roster ↔ intake identity link, shared by the portal
// (facilityService.js) and Will's intake record (intakeFulfillment.js). Kept
// free of intake-service imports so both sides can use it without a cycle.
import { SIDES, sideTeam, playerKey } from './facilityLogic.js';

// Teams as this facility calls them: its own wording where it has one, else
// the team record's. SQL over `teams t` left-joined to its `facility_teams ft`.
export const TEAM_NAME = 'COALESCE(ft.name, t.name)';
export const TEAM_AGE = "COALESCE(ft.age_group, t.age_group, '')";

export function facilityTeamsById(db, facilityId, ids) {
  const list = [...new Set(ids.filter(Boolean).map(Number))];
  if (!list.length) return new Map();
  return new Map(db.prepare(
    `SELECT t.id, ${TEAM_NAME} AS name, ${TEAM_AGE} AS age_group FROM teams t LEFT JOIN facility_teams ft ON ft.team_id = t.id AND ft.facility_id = ?
      WHERE t.id IN (${list.map(() => '?').join(',')})`
  ).all(facilityId, ...list).map(t => [t.id, t]));
}

export function gameSideTeams(db, game) {
  const teams = facilityTeamsById(db, game.facility_id, [game.home_team_id, game.away_team_id]);
  return Object.fromEntries(SIDES.map(s => [s, sideTeam(game, s, teams)]));
}

export function gameSideNames(db, game) {
  const sides = gameSideTeams(db, game);
  return Object.fromEntries(SIDES.map(s => [s, sides[s].name]));
}

// A side's lineup as stored: who played (batting order first), and pitchers.
export function gameLineups(db, gameId) {
  const rows = db.prepare('SELECT * FROM facility_game_players WHERE game_id = ? ORDER BY side, sort, id').all(gameId)
    .map(r => ({ ...r, key: playerKey(r) }));
  return Object.fromEntries(SIDES.map(side => {
    const mine = rows.filter(r => r.side === side);
    const batting = mine.filter(r => r.batting_order).sort((a, b) => a.batting_order - b.batting_order);
    const bench = mine.filter(r => !r.batting_order);
    const pitchers = mine.filter(r => r.pitch_order).sort((a, b) => a.pitch_order - b.pitch_order)
      .map(r => ({ key: r.key, id: r.id, first_name: r.first_name, last_name: r.last_name, jersey: r.jersey, pitch_order: r.pitch_order, entered_inning: r.entered_inning }));
    return [side, { batting, bench, pitchers, count: mine.length }];
  }));
}

// What Will's record shows for a facility game: the facility, event, both
// sides with their lineups and pitchers, and the GameChanger reference.
export function facilityGameRecord(db, sub) {
  if (!sub.facility_id) return null;
  const facility = db.prepare('SELECT id, slug, name FROM facilities WHERE id = ?').get(sub.facility_id);
  const game = db.prepare('SELECT * FROM facility_games WHERE submission_id = ?').get(sub.id);
  if (!facility) return null;
  if (!game) return { facility, game: null };
  const event = game.event_id ? db.prepare(
    'SELECT e.id, e.name, e.start_date, e.end_date, e.tournament_id, t.name AS tournament_name FROM facility_events e LEFT JOIN tournaments t ON t.id = e.tournament_id WHERE e.id = ?'
  ).get(game.event_id) : null;
  const names = gameSideNames(db, game);
  const lineups = gameLineups(db, game.id);
  return {
    facility,
    event,
    game: {
      id: game.id, game_date: game.game_date, start_time: game.start_time, division: game.division, field: game.field, game_number: game.game_number,
      location: game.location, coverage: game.coverage, home_score: game.home_score, away_score: game.away_score,
      gamechanger_url: game.gamechanger_url, gamechanger_note: game.gamechanger_note, notes: game.notes,
      created_by_name: game.created_by_name, updated_by_name: game.updated_by_name, updated_at: game.updated_at,
    },
    sides: SIDES.map(side => ({
      side, name: names[side], team_id: game[`${side}_team_id`], facility_team: !!game[`${side}_team_id`],
      score: game[`${side}_score`], ...lineups[side],
    })),
  };
}

// Staff confirmed who an athlete on a facility game is: the facility's
// roster row learns the same identity, so the next game starts linked.
export function rosterIdentityFromAthlete(db, athlete, playerId, actorId) {
  if (!athlete?.facility_roster_id || !playerId) return;
  db.prepare(
    "UPDATE facility_roster SET player_id = ?, confirmed_by = ?, confirmed_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND player_id IS NULL"
  ).run(playerId, actorId, athlete.facility_roster_id);
}
