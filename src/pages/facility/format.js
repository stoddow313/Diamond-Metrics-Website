// Formatting helpers and the workspace context for the facility pages.
import { useOutletContext } from 'react-router-dom';
import { fmtDate } from '../../lib/intake';

export const muted = { color: '#94a3b8' };
export const faint = { color: '#64748b' };
export const line = { borderColor: '#1e3a5f' };

// "Dec 28 · 9:30 AM"
export function when(g) {
  const time = g.start_time ? new Date(`2000-01-01T${g.start_time}`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
  return [g.game_date && fmtDate(g.game_date).replace(/, \d{4}$/, ''), time].filter(Boolean).join(' · ');
}

export const where = g => [g.division, g.field, g.game_number && `Game ${g.game_number}`].filter(Boolean).join(' · ');

export function matchup(g) {
  const score = s => (s.score != null && s.score !== '' ? ` ${s.score}` : '');
  const home = g.home?.name || '';
  const away = g.away?.name || '';
  if (!home && !away) return '';
  return `${home || 'TBD'}${score(g.home || {})} vs ${away || 'TBD'}${score(g.away || {})}`;
}

// "Huskers · 12U", or just "GMB 12U" when the name already says it.
export const teamLabel = t => (t.age_group && !t.name.toLowerCase().includes(t.age_group.toLowerCase()) ? `${t.name} · ${t.age_group}` : t.name);

// Teams and events. Not `=== 'active'`: the site can be live a little before
// the API that sends a team's status.
export const isActive = t => t.status !== 'archived';

export const fullName = p => `${p.first_name || ''} ${p.last_name || ''}`.trim();

// { ws, reload, slug, base } from FacilityShell.
export const useWorkspace = () => useOutletContext();
