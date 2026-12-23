// The facility upload workspace (/facility/{slug}): one shared place where a
// facility's named users keep their teams' rosters, their events, and every
// game's footage and lineups. Each game becomes a Diamond Metrics intake
// record; staff review it in Command. docs/COMMAND_OPS.md §3.26.
import { useCallback, useEffect, useState } from 'react';
import { Link, NavLink, Navigate, Outlet, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Film, Plus, Users, ClipboardPaste, Pencil, Trophy, Archive, RotateCcw, Upload, Mail } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../lib/api';
import { fmtDate, timeAgo, INTERNAL_ROLES } from '../../lib/intake';
import BrandMark from '../../components/BrandMark';
import { Tooltip, InfoTip } from '../../components/Tooltip';
import { Field, TextInput, Select, PrimaryButton, GhostButton, ErrorNote } from '../../components/admin/ui';
import { Card, PageTitle, StatusPill, Banner, SectionTitle, TextArea } from '../intake/ui';
import { Verified, Chip, FilterChips, CopyLink, TextButton } from './shared';
import { muted, faint, line, when, where, matchup, fullName, teamLabel, isActive, useWorkspace } from './format';

const PAGE_BG = { background: 'linear-gradient(180deg, #06122b 0%, #081a3d 100%)' };
const HEADER = { borderColor: '#1e3a5f', backgroundColor: 'rgba(6, 18, 43, 0.9)' };
const navStyle = ({ isActive }) => ({ color: isActive ? '#38bdf8' : '#cfe8ff' });

// ── Shell ────────────────────────────────────────────────────────────────
export function FacilityShell() {
  const { slug } = useParams();
  const { user, loading, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [ws, setWs] = useState(null);
  const [error, setError] = useState(null);

  const reload = useCallback(() => api.facility(slug).then(r => { setWs(r); setError(null); return r; }), [slug]);
  useEffect(() => {
    if (!user) return;
    reload().catch(err => setError(err));
  }, [user, reload]);

  if (loading) return null;
  if (!user || error?.status === 401) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;

  const internal = INTERNAL_ROLES.includes(user.role);
  const base = `/facility/${slug}`;
  return (
    <div className="min-h-screen" style={PAGE_BG}>
      <header className="border-b" style={HEADER}>
        {/* Phones: brand and sign-out on one row, the workspace nav below. */}
        <div className="max-w-6xl mx-auto px-4 py-3 flex items-center gap-x-5 gap-y-2 flex-wrap">
          <Link to={base} aria-label="Workspace home" className="order-1"><BrandMark /></Link>
          {ws && (
            <div className="order-3 w-full sm:order-2 sm:w-auto flex items-center gap-x-5 gap-y-2 flex-wrap min-w-0">
              <span className="text-xs font-bold tracking-widest uppercase px-2 py-1 rounded truncate max-w-[16rem]" style={{ backgroundColor: 'rgba(56, 189, 248, 0.12)', color: '#38bdf8' }} data-testid="facility-name">
                {ws.facility.name}
              </span>
              <nav className="flex items-center gap-4 text-sm font-bold" aria-label="Workspace">
                <NavLink to={base} end style={navStyle} className="hover:underline">Games</NavLink>
                <NavLink to={`${base}/teams`} style={navStyle} className="hover:underline">Teams</NavLink>
                <NavLink to={`${base}/events`} style={navStyle} className="hover:underline">Events</NavLink>
                <NavLink to={`${base}/people`} style={navStyle} className="hover:underline">People</NavLink>
              </nav>
            </div>
          )}
          <div className="order-2 sm:order-3 ml-auto flex items-center gap-3">
            {internal && <Link to={ws ? `/command/facilities/${ws.facility.id}` : '/command/facilities'} className="text-sm font-bold hover:underline" style={{ color: '#fbbf24' }}>Command ↗</Link>}
            {ws?.viewer.staff_portal && <Link to="/staff" className="text-sm font-bold hover:underline hidden sm:inline" style={muted}>Staff portal</Link>}
            <span className="text-sm hidden md:inline" style={muted}>{user.name || user.email}</span>
            <button type="button" onClick={async () => { await logout(); navigate('/login'); }}
              className="text-sm font-bold px-3 py-1.5 sm:px-4 sm:py-2 rounded-xl border cursor-pointer hover:bg-slate-800" style={{ borderColor: '#334155', color: '#cfe8ff' }}>
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main className="max-w-6xl mx-auto px-4 py-8" style={{ display: 'block' }}>
        {error ? (
          <Card className="p-8 text-center max-w-xl mx-auto" data-testid="no-access">
            <h1 className="text-xl font-bold text-white mb-2">{error.status === 404 ? 'This workspace isn’t available' : 'Something went wrong'}</h1>
            <p className="text-sm" style={muted}>
              {error.status === 404 ? `${user.email} doesn’t have access here. Ask your facility admin or Diamond Metrics to add you.` : error.message}
            </p>
          </Card>
        ) : !ws ? <p style={muted}>Loading…</p> : (
          <>
            {ws.facility.status === 'paused' && <Banner tone="warn" className="mb-6" title="This workspace is paused">You can look at everything, but nothing can be changed until Diamond Metrics turns it back on.</Banner>}
            {ws.viewer.kind === 'internal' && <Banner tone="info" className="mb-6" title="Viewing as Diamond Metrics staff">{ws.viewer.can_edit ? 'You can correct games and rosters; uploads and submitting stay with the facility.' : 'Read-only for your role.'}</Banner>}
            <Outlet context={{ ws, reload, slug, base }} />
          </>
        )}
      </main>
    </div>
  );
}

// ── Games (home) ─────────────────────────────────────────────────────────
const GROUPS = {
  draft: ['draft'],
  review: ['received', 'processing', 'analysis', 'metrics_ready'],
  action: ['action_required'],
  complete: ['complete'],
};

export function FacilityGamesPage() {
  const { ws, slug, base } = useWorkspace();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const view = params.get('view') || 'all';
  const event = params.get('event') || '';
  const team = params.get('team') || '';
  const set = (k, v) => setParams(p => { const n = new URLSearchParams(p); if (v && v !== 'all') n.set(k, v); else n.delete(k); return n; }, { replace: true });

  const scoped = ws.games.filter(g => (!event || String(g.event?.id) === event) && (!team || [g.home.team_id, g.away.team_id].map(String).includes(team)));
  const count = key => scoped.filter(g => GROUPS[key].includes(g.status.key)).length;
  const games = view === 'all' ? scoped : scoped.filter(g => GROUPS[view].includes(g.status.key));
  const activeEvents = ws.events.filter(isActive);
  const teams = ws.teams.filter(isActive);
  const archivedTeams = ws.teams.filter(t => !isActive(t));

  async function start() {
    setBusy(true); setError('');
    try {
      const defaultEvent = event || (activeEvents.length === 1 ? activeEvents[0].id : '');
      const ev = ws.events.find(e => String(e.id) === String(defaultEvent));
      const home = teams.find(t => String(t.id) === team);
      const r = await api.facilityCreateGame(slug, {
        event_id: defaultEvent || null, home_team_id: home?.id || null,
        game_date: ev?.start_date && ev.start_date >= new Date().toISOString().slice(0, 10) ? ev.start_date : new Date().toISOString().slice(0, 10),
        division: home?.age_group || '',
      });
      navigate(`${base}/games/${r.game.id}`);
    } catch (err) { setError(err.message); setBusy(false); }
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_17rem] gap-6 items-start" data-testid="facility-games">
      <div className="min-w-0">
        <PageTitle title="Games" hint="Each game is its own record: the event, both teams, who played and in what order, and the video. Everyone on your workspace sees the same list."
          actions={ws.viewer.can_upload && <PrimaryButton type="button" onClick={start} disabled={busy} data-testid="start-game"><span className="inline-flex items-center gap-1.5"><Plus size={16} aria-hidden="true" />{busy ? 'Starting…' : 'New game'}</span></PrimaryButton>} />
        <ErrorNote>{error}</ErrorNote>
        <div className="flex gap-3 flex-wrap items-center justify-between mb-4">
          <FilterChips label="Status" value={view} onChange={v => set('view', v)} items={[
            { key: 'all', label: 'All', n: scoped.length },
            { key: 'draft', label: 'In progress', n: count('draft') },
            { key: 'action', label: 'Needs you', n: count('action') },
            { key: 'review', label: 'With Diamond Metrics', n: count('review') },
            { key: 'complete', label: 'Complete', n: count('complete') },
          ]} />
          <div className="flex gap-2">
            <div className="w-44"><Select value={event} onChange={e => set('event', e.target.value)} aria-label="Event">
              <option value="">All events</option>
              {ws.events.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
            </Select></div>
            <div className="w-36"><Select value={team} onChange={e => set('team', e.target.value)} aria-label="Team">
              <option value="">All teams</option>
              {teams.map(t => <option key={t.id} value={t.id}>{teamLabel(t)}</option>)}
              {archivedTeams.length > 0 && <optgroup label="Archived">{archivedTeams.map(t => <option key={t.id} value={t.id}>{teamLabel(t)}</option>)}</optgroup>}
            </Select></div>
          </div>
        </div>

        {games.length === 0 ? (
          <Card className="p-10 text-center">
            <p className="text-white font-bold mb-1">{ws.games.length ? 'No games match' : 'No games yet'}</p>
            <p className="text-sm" style={muted}>{ws.games.length ? 'Try another filter.' : teams.length ? 'Start one with “New game”.' : <NoTeams ws={ws} base={base} />}</p>
          </Card>
        ) : (
          <div className="flex flex-col gap-2.5">
            {games.map(g => <GameCard key={g.id} g={g} to={`${base}/games/${g.id}`} />)}
          </div>
        )}

        {ws.history.length > 0 && (
          <div className="mt-8">
            <SectionTitle hint="Games Diamond Metrics handled before this workspace, attached by our team.">Earlier games</SectionTitle>
            <Card className="px-5 py-2">
              {ws.history.map(h => (
                <div key={`${h.kind}${h.id}`} className="py-2.5 border-t first:border-t-0 flex items-center justify-between gap-3 flex-wrap" style={line}>
                  <div className="min-w-0">
                    <p className="text-sm text-white">{[h.game_date && fmtDate(h.game_date), [h.team, h.opponent].filter(Boolean).join(' vs ')].filter(Boolean).join(' · ') || 'Game'}</p>
                    {h.event && <p className="text-xs" style={faint}>{h.event}</p>}
                  </div>
                  <span className="text-xs font-bold" style={muted}>{h.status}</span>
                </div>
              ))}
            </Card>
          </div>
        )}
      </div>

      <aside className="flex flex-col gap-6">
        <Card className="p-5">
          <SectionTitle aside={<Link to={`${base}/teams`} className="text-xs font-bold hover:underline" style={{ color: '#38bdf8' }}>All</Link>}>Teams</SectionTitle>
          {teams.length === 0 ? <p className="text-sm" style={faint}>None yet.</p> : teams.map(t => (
            <Link key={t.id} to={`${base}/teams/${t.id}`} className="flex items-center justify-between gap-3 py-1.5 hover:underline">
              <span className="text-sm font-bold text-white truncate">{t.name}</span>
              <span className="text-xs inline-flex items-center gap-1 shrink-0" style={faint}><Users size={12} aria-hidden="true" />{t.players}</span>
            </Link>
          ))}
        </Card>
        {ws.activity.length > 0 && (
          <Card className="p-5">
            <SectionTitle>Recent activity</SectionTitle>
            <ol className="flex flex-col gap-2.5">
              {ws.activity.slice(0, 8).map((a, i) => (
                <li key={i} className="text-xs">
                  {a.game_id ? <Link to={`${base}/games/${a.game_id}`} className="hover:underline" style={{ color: '#e2e8f0' }}>{a.message}</Link> : <span style={{ color: '#e2e8f0' }}>{a.message}</span>}
                  <span className="block" style={faint}>{a.actor_name || 'Diamond Metrics'} · {timeAgo(a.created_at)}</span>
                </li>
              ))}
            </ol>
          </Card>
        )}
      </aside>
    </div>
  );
}

function GameCard({ g, to }) {
  const players = g.home.players + g.away.players;
  return (
    <Link to={to} className="block rounded-2xl border px-4 py-3.5 hover:bg-slate-800/40 transition-colors" style={{ backgroundColor: 'rgba(15, 23, 42, 0.78)', borderColor: '#1e3a5f' }} data-testid={`game-${g.id}`}>
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="min-w-0">
          <p className="text-sm font-bold text-white">{matchup(g) || 'Teams not chosen yet'}</p>
          <p className="text-xs mt-1" style={muted}>{[when(g), g.event?.name, where(g)].filter(Boolean).join(' · ') || 'No date yet'}</p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <span className="inline-flex items-center gap-2.5 text-xs" style={faint}>
            <Tooltip content={`${players} player${players === 1 ? '' : 's'} listed`} focusable={false}><span className="inline-flex items-center gap-1"><Users size={13} aria-hidden="true" />{players}</span></Tooltip>
            <Tooltip content={`${g.files.videos} video${g.files.videos === 1 ? '' : 's'}${g.files.uploading ? ` · ${g.files.uploading} unfinished` : ''}`} focusable={false}>
              <span className="inline-flex items-center gap-1" style={{ color: g.files.uploading ? '#fbbf24' : undefined }}><Film size={13} aria-hidden="true" />{g.files.videos}</span>
            </Tooltip>
          </span>
          <StatusPill status={g.status} focusable={false} />
        </div>
      </div>
      <p className="text-[11px] mt-1.5" style={faint}>{g.updated_by_name ? `${g.updated_by_name} · ` : ''}{timeAgo(g.updated_at)}</p>
    </Link>
  );
}

// ── Teams and rosters ────────────────────────────────────────────────────
function NoTeams({ ws, base }) {
  if (!ws.viewer.can_manage_teams) return 'Your facility admin adds the teams.';
  return <Link to={`${base}/teams?new=1`} className="font-bold hover:underline" style={{ color: '#38bdf8' }}>Add your first team</Link>;
}

export function FacilityTeamsPage() {
  const { ws, slug, base, reload } = useWorkspace();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const manage = ws.viewer.can_manage_teams;
  const [editing, setEditing] = useState(params.get('new') && manage ? 'new' : null);   // 'new' | team
  const [error, setError] = useState('');
  const active = ws.teams.filter(isActive);
  const archived = ws.teams.filter(t => !isActive(t));
  const edit = t => { setError(''); setEditing(t); window.scrollTo(0, 0); };

  async function save(body) {
    setError('');
    try {
      if (editing === 'new') {
        const { team } = await api.facilityCreateTeam(slug, body);
        await reload();
        navigate(`${base}/teams/${team.id}`);   // the roster comes next
        return;
      }
      await api.facilityUpdateTeam(slug, editing.id, body);
      await reload();
      setEditing(null);
    } catch (err) { setError(err.message); }
  }
  async function setStatus(t, status) {
    setError('');
    try { await api.facilityUpdateTeam(slug, t.id, { status }); if (editing?.id === t.id) setEditing(null); await reload(); }
    catch (err) { setError(err.message); }
  }

  // The name's link covers the card; the buttons sit above it.
  const card = t => (
    <Card key={t.id} className="relative p-5 hover:bg-slate-800/40 transition-colors" data-testid={`team-${t.id}`}>
      <div className="flex items-start justify-between gap-3">
        <Link to={`${base}/teams/${t.id}`} className="text-base font-bold text-white min-w-0 break-words after:absolute after:inset-0 after:rounded-2xl">{t.name}</Link>
        {manage && (
          <span className="relative z-10 flex items-center gap-3 shrink-0">
            <TextButton onClick={() => edit(t)} aria-label={`Edit ${t.name}`}>Edit</TextButton>
            {isActive(t)
              ? <Tooltip content="Archive — hides it from new games and events. Its roster and games stay."><button type="button" aria-label={`Archive ${t.name}`} className="p-1 cursor-pointer" style={faint} onClick={() => setStatus(t, 'archived')}><Archive size={14} /></button></Tooltip>
              : <TextButton tone="#38bdf8" onClick={() => setStatus(t, 'active')} aria-label={`Restore ${t.name}`}>Restore</TextButton>}
          </span>
        )}
      </div>
      <p className="text-xs mt-1" style={muted}>{[t.age_group, t.level].filter(Boolean).join(' · ') || '—'}</p>
      <p className="text-xs mt-3 flex items-center gap-3" style={faint}>
        <span className="inline-flex items-center gap-1"><Users size={13} aria-hidden="true" />{t.players} player{t.players === 1 ? '' : 's'}</span>
        {t.confirmed > 0 && <span className="relative z-10 inline-flex items-center gap-1"><Verified size={13} />{t.confirmed}</span>}
      </p>
    </Card>
  );
  const grid = 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4';

  return (
    <div data-testid="facility-teams">
      <PageTitle title="Teams" hint={`Each team keeps its own roster. ${manage ? 'Games you’ve submitted keep the team name, division and lineup they were sent with, whatever you change here.' : 'Your facility admin adds, renames and archives teams.'}`}
        actions={manage && !editing && <PrimaryButton type="button" onClick={() => edit('new')}><span className="inline-flex items-center gap-1.5"><Plus size={16} aria-hidden="true" />New team</span></PrimaryButton>} />
      {!editing && <ErrorNote>{error}</ErrorNote>}
      {editing && <TeamForm key={editing.id || 'new'} team={editing === 'new' ? null : editing} error={error} onSave={save} onCancel={() => { setEditing(null); setError(''); }} />}
      {active.length === 0 && !editing && <Card className="p-10 text-center"><p className="text-sm" style={muted}>{manage ? 'No teams yet.' : <NoTeams ws={ws} base={base} />}</p></Card>}
      {active.length > 0 && <div className={grid}>{active.map(card)}</div>}
      {archived.length > 0 && (
        <details className="mt-6" data-testid="archived-teams">
          <summary className="text-xs font-bold cursor-pointer" style={muted}>Archived ({archived.length})</summary>
          <div className={`${grid} mt-3`}>{archived.map(card)}</div>
        </details>
      )}
    </div>
  );
}

const AGE_DIVISIONS = ['8U', '9U', '10U', '11U', '12U', '13U', '14U', '15U', '16U', '17U', '18U'];

function TeamForm({ team, error, onSave, onCancel }) {
  const [v, setV] = useState({ name: team?.name || '', age_group: team?.age_group || '' });
  const [busy, setBusy] = useState(false);
  const set = k => e => setV(x => ({ ...x, [k]: e.target.value }));
  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    await onSave(v);
    setBusy(false);
  }
  return (
    <Card className="p-5 mb-6" data-testid="team-form">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <ErrorNote>{error}</ErrorNote>
        <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-3 max-w-2xl">
          <Field label="Name" hint={team?.shared ? 'This team is also used outside your workspace, so a new name or division shows here only.' : undefined}>
            <TextInput value={v.name} onChange={set('name')} required maxLength={100} placeholder="GMB 12U" autoFocus />
          </Field>
          <Field label="Age division"><TextInput value={v.age_group} onChange={set('age_group')} maxLength={30} placeholder="12U" list="age-divisions" /></Field>
          <datalist id="age-divisions">{AGE_DIVISIONS.map(a => <option key={a} value={a} />)}</datalist>
        </div>
        <div className="flex gap-2">
          <PrimaryButton type="submit" disabled={busy || !v.name.trim()}>{busy ? 'Saving…' : team ? 'Save' : 'Create team'}</PrimaryButton>
          <GhostButton type="button" onClick={onCancel}>Cancel</GhostButton>
        </div>
      </form>
    </Card>
  );
}

const BLANK_PLAYER = { jersey: '', first_name: '', last_name: '', positions: '', bats: '', throws: '', grad_year: '' };

export function FacilityRosterPage() {
  const { ws, slug, base, reload } = useWorkspace();
  const { teamId } = useParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState(BLANK_PLAYER);
  const [paste, setPaste] = useState(null);       // null | { text, parsed }
  const [editing, setEditing] = useState(null);   // { id, ...fields }
  const [notice, setNotice] = useState('');
  const [teamForm, setTeamForm] = useState(false);
  const canEdit = ws.viewer.can_edit;
  const manage = ws.viewer.can_manage_teams;
  // Facility admins only: the address each player's claim link will go to.
  const emails = !!ws.viewer.can_see_emails;

  const load = useCallback(() => api.facilityTeam(slug, teamId).then(setData).catch(err => setError(err.message)), [slug, teamId]);
  useEffect(() => { load(); }, [load]);

  async function run(fn, after) {
    setError(''); setNotice('');
    try { const r = await fn(); after?.(r); await load(); reload().catch(() => {}); }
    catch (err) { setError(err.message); }
  }
  const added = r => setNotice([
    (r.added > 0 || !r.emails_added) && `${r.added} added`,
    r.emails_added > 0 && `${r.emails_added} parent email${r.emails_added === 1 ? '' : 's'} added`,
    r.duplicates.length > 0 && `already on the roster: ${r.duplicates.join(', ')}`,
    r.emails_kept?.length > 0 && `kept the email already on file for ${r.emails_kept.join(', ')}`,
    r.emails_ignored > 0 && 'parent emails weren’t saved — a facility admin adds those',
  ].filter(Boolean).join(' · '));
  const add = () => run(() => api.facilityAddPlayers(slug, teamId, [draft]), r => { added(r); setDraft(BLANK_PLAYER); });
  const save = () => run(() => api.facilityUpdatePlayer(slug, editing.id, editing), () => setEditing(null));
  const edit = p => setEditing({ id: p.id, ...BLANK_PLAYER, ...Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v ?? ''])) });
  // Enter in a row's box does what its button does.
  const onEnter = fn => e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); fn(); } };

  if (!data) return error ? <Banner tone="error">{error}</Banner> : <p style={muted}>Loading…</p>;
  const { team, roster, removed } = data;
  // Names already on the roster are shown greyed and left out of the add.
  const nameKey = p => `${p.first_name} ${p.last_name}`.trim().toLowerCase().replace(/\s+/g, ' ');
  // Pasting someone again still fills in a parent email they were missing.
  const onRoster = new Map(roster.map(p => [nameKey(p), p]));
  const fillsEmail = p => emails && !!p.parent_email && onRoster.has(nameKey(p)) && !onRoster.get(nameKey(p)).parent_email;
  const pasted = paste?.parsed?.players || [];
  const fresh = pasted.filter(p => !onRoster.has(nameKey(p)));
  const fills = pasted.filter(fillsEmail);
  const noEmail = emails ? roster.filter(p => !p.parent_email).length : 0;

  return (
    <div data-testid="facility-roster">
      <Link to={`${base}/teams`} className="text-xs hover:underline" style={faint}>← Teams</Link>
      <PageTitle title={team.name} hint="Edits here never change games already recorded — each game keeps the lineup it was saved with. A check mark means Diamond Metrics has confirmed the player’s identity."
        actions={!paste && !teamForm && <>
          {manage && !isActive(team) && <GhostButton type="button" onClick={() => run(() => api.facilityUpdateTeam(slug, teamId, { status: 'active' }))}><span className="inline-flex items-center gap-1.5"><RotateCcw size={15} aria-hidden="true" />Restore</span></GhostButton>}
          {manage && <GhostButton type="button" onClick={() => { setError(''); setTeamForm(true); }}><span className="inline-flex items-center gap-1.5"><Pencil size={15} aria-hidden="true" />Edit team</span></GhostButton>}
          {canEdit && <GhostButton type="button" onClick={() => setPaste({ text: '', parsed: null })}><span className="inline-flex items-center gap-1.5"><ClipboardPaste size={15} aria-hidden="true" />Paste a roster</span></GhostButton>}
        </>}>
        {[team.age_group, team.level].filter(Boolean).join(' · ')}{team.age_group || team.level ? ' · ' : ''}{roster.length} player{roster.length === 1 ? '' : 's'}
        {noEmail > 0 && <span style={{ color: '#fbbf24' }}> · {noEmail} without a parent email</span>}
        {!isActive(team) && <span className="ml-2"><Chip tip="Hidden from new games and events">Archived</Chip></span>}
      </PageTitle>
      {teamForm
        ? <TeamForm team={team} error={error} onSave={body => run(() => api.facilityUpdateTeam(slug, teamId, body), () => setTeamForm(false))} onCancel={() => { setTeamForm(false); setError(''); }} />
        : <ErrorNote>{error}</ErrorNote>}
      {notice && <Banner tone="success" className="mb-4">{notice}</Banner>}

      {paste && (
        <Card className="p-5 mb-6" data-testid="roster-paste">
          <SectionTitle hint={`One player per line — e.g. “12 Sam Smith SS” or “Smith, Sam #12”${emails ? ', with a parent’s email if you have it. Players already on the roster just get their missing email.' : '.'} Copy it straight from a spreadsheet or GameChanger.`}>Paste a roster</SectionTitle>
          {!paste.parsed ? (
            <>
              <TextArea rows={8} value={paste.text} onChange={e => setPaste({ text: e.target.value, parsed: null })} placeholder={emails ? '12 Sam Smith SS parent@example.com\n4 Jordan Lee C/1B parent@example.com\n…' : '12 Sam Smith SS\n4 Jordan Lee C/1B\n…'} />
              <div className="flex gap-2 mt-3">
                <PrimaryButton type="button" disabled={!paste.text.trim()} onClick={() => run(() => api.facilityParseRoster(slug, paste.text), r => setPaste(p => ({ ...p, parsed: r })))}>Preview</PrimaryButton>
                <GhostButton type="button" onClick={() => setPaste(null)}>Cancel</GhostButton>
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-col">
                {pasted.map((p, i) => (
                  <div key={i} className="py-1.5 border-t first:border-t-0 text-sm flex items-center gap-3 flex-wrap" style={{ ...line, opacity: onRoster.has(nameKey(p)) && !fillsEmail(p) ? 0.5 : 1 }}>
                    <span className="w-8 text-right font-mono" style={muted}>{p.jersey || '—'}</span>
                    <span className="text-white">{fullName(p)}</span>
                    <span style={faint}>{p.positions}</span>
                    {emails && p.parent_email && <span className="break-all" style={muted}>{p.parent_email}</span>}
                    {onRoster.has(nameKey(p)) && (fillsEmail(p) ? <Chip tone="#4ade80" bg="rgba(74, 222, 128, 0.12)">Adds email</Chip> : <Chip>On the roster</Chip>)}
                  </div>
                ))}
              </div>
              {paste.parsed.skipped.length > 0 && <p className="text-xs mt-3" style={{ color: '#fbbf24' }}>Couldn’t read: {paste.parsed.skipped.join(' · ')}</p>}
              {emails && paste.parsed.extra_emails?.length > 0 && <p className="text-xs mt-3" style={{ color: '#fbbf24' }}>One email per player — kept the first for {paste.parsed.extra_emails.join(', ')}</p>}
              <div className="flex gap-2 mt-4">
                <PrimaryButton type="button" disabled={!fresh.length && !fills.length} onClick={() => run(() => api.facilityAddPlayers(slug, teamId, [...fresh, ...fills]), r => { added(r); setPaste(null); })}>
                  Add {[(fresh.length > 0 || !fills.length) && `${fresh.length} player${fresh.length === 1 ? '' : 's'}`, fills.length > 0 && `${fills.length} email${fills.length === 1 ? '' : 's'}`].filter(Boolean).join(' and ')}
                </PrimaryButton>
                <GhostButton type="button" onClick={() => setPaste(p => ({ ...p, parsed: null }))}>Edit</GhostButton>
              </div>
            </>
          )}
        </Card>
      )}

      <Card className="overflow-x-auto">
        <table className={`w-full text-sm ${emails ? 'min-w-[940px]' : 'min-w-[720px]'}`}>
          <thead>
            <tr className="text-left text-xs uppercase tracking-wider" style={faint}>
              <th className="px-4 py-3 w-16">#</th><th className="px-4 py-3">Player</th>
              {emails && <th className="px-4 py-3 w-56"><span className="inline-flex items-center gap-1.5">Parent email<InfoTip label="About parent emails">Where we send the link to the player’s profile once their results are ready. Only facility admins and Diamond Metrics can see it.</InfoTip></span></th>}
              <th className={`px-4 py-3 ${emails ? 'w-28' : ''}`}>Positions</th>
              <th className="px-4 py-3 w-20">B/T</th><th className="px-4 py-3 w-20">Grad</th><th className="px-4 py-3 w-16">Games</th><th className="px-4 py-3 w-32" />
            </tr>
          </thead>
          <tbody>
            {canEdit && (
              <tr className="border-t" style={line} data-testid="add-player" onKeyDown={onEnter(() => draft.first_name.trim() && draft.last_name.trim() && add())}>
                <PlayerInputs value={draft} onChange={setDraft} emails={emails} />
                <td className="px-4 py-2">
                  <PrimaryButton type="button" disabled={!draft.first_name.trim() || !draft.last_name.trim()} style={{ padding: '6px 12px' }}
                    onClick={add}>Add</PrimaryButton>
                </td>
              </tr>
            )}
            {roster.map(p => editing?.id === p.id ? (
              <tr key={p.id} className="border-t" style={line} onKeyDown={onEnter(save)}>
                <PlayerInputs value={editing} onChange={setEditing} nameLocked={p.verified} emails={emails} focusEmail={!editing.parent_email} />
                <td className="px-4 py-2 whitespace-nowrap">
                  <TextButton tone="#38bdf8" onClick={save}>Save</TextButton>
                  <TextButton className="ml-3" onClick={() => setEditing(null)}>Cancel</TextButton>
                </td>
              </tr>
            ) : (
              <tr key={p.id} className="border-t" style={line} data-testid={`player-${p.id}`}>
                <td className="px-4 py-2.5 font-mono" style={muted}>{p.jersey || '—'}</td>
                <td className="px-4 py-2.5"><span className="inline-flex items-center gap-1.5 font-bold text-white">{fullName(p)}{p.verified && <Verified />}{!emails && p.has_parent_email && <Tooltip content="A parent email is on file"><Mail size={13} style={faint} aria-label="Parent email on file" /></Tooltip>}</span></td>
                {emails && <td className="px-4 py-2.5" style={muted}>{p.parent_email ? <span className="break-all">{p.parent_email}</span> : canEdit ? <TextButton tone="#38bdf8" aria-label={`Add a parent email for ${fullName(p)}`} onClick={() => edit(p)}>Add email</TextButton> : '—'}</td>}
                <td className="px-4 py-2.5" style={{ color: '#cfe8ff' }}>{p.positions || <span style={faint}>—</span>}</td>
                <td className="px-4 py-2.5" style={muted}>{p.bats || p.throws ? `${p.bats || '?'}/${p.throws || '?'}` : '—'}</td>
                <td className="px-4 py-2.5" style={muted}>{p.grad_year || '—'}</td>
                <td className="px-4 py-2.5" style={muted}>{p.games}</td>
                <td className="px-4 py-2.5 whitespace-nowrap text-right">
                  {canEdit && <span className="inline-flex items-center gap-2">
                    <Tooltip content="Edit"><button type="button" aria-label={`Edit ${fullName(p)}`} className="p-1 cursor-pointer flex" style={faint} onClick={() => edit(p)}><Pencil size={14} /></button></Tooltip>
                    <TextButton onClick={() => window.confirm(`Take ${fullName(p)} off the roster? Games they played in keep them.`) && run(() => api.facilityRemovePlayer(slug, p.id))}>Remove</TextButton>
                  </span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {roster.length === 0 && <p className="text-sm px-4 pb-4" style={faint}>No players yet{canEdit ? ' — add them above or paste a list.' : '.'}</p>}
      </Card>

      {removed.length > 0 && (
        <details className="mt-6">
          <summary className="text-xs font-bold cursor-pointer" style={muted}>Removed players ({removed.length})</summary>
          <div className="mt-2 flex flex-col gap-1.5">
            {removed.map(p => (
              <div key={p.id} className="flex items-center gap-3 text-sm">
                <span style={muted}>{p.jersey ? `#${p.jersey} ` : ''}{fullName(p)}</span>
                {canEdit && <TextButton tone="#38bdf8" onClick={() => run(() => api.facilityRestorePlayer(slug, p.id))}><span className="inline-flex items-center gap-1"><RotateCcw size={12} aria-hidden="true" />Restore</span></TextButton>}
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function PlayerInputs({ value: v, onChange, nameLocked = false, emails = false, focusEmail = false }) {
  const set = k => e => onChange(x => ({ ...x, [k]: e.target.value }));
  const small = { padding: '6px 8px' };
  return (
    <>
      <td className="px-4 py-2"><TextInput value={v.jersey} onChange={set('jersey')} placeholder="#" maxLength={3} style={small} aria-label="Jersey" /></td>
      <td className="px-4 py-2">
        <div className="flex flex-col sm:flex-row gap-2 min-w-[7.5rem] sm:min-w-[13rem]">
          <TextInput value={v.first_name} onChange={set('first_name')} placeholder="First" disabled={nameLocked} style={small} aria-label="First name" />
          <TextInput value={v.last_name} onChange={set('last_name')} placeholder="Last" disabled={nameLocked} style={small} aria-label="Last name" />
        </div>
      </td>
      {emails && <td className="px-4 py-2"><TextInput type="email" value={v.parent_email || ''} onChange={set('parent_email')} placeholder="parent@example.com" maxLength={200} autoComplete="off" autoFocus={focusEmail} style={small} aria-label="Parent email" /></td>}
      <td className="px-4 py-2"><TextInput value={v.positions} onChange={set('positions')} placeholder="SS, P" style={small} aria-label="Positions" /></td>
      <td className="px-4 py-2">
        <div className="flex gap-1">
          <Select value={v.bats} onChange={set('bats')} style={{ ...small, width: '3.25rem', flex: 'none' }} aria-label="Bats"><option value="">B</option><option>R</option><option>L</option><option>S</option></Select>
          <Select value={v.throws} onChange={set('throws')} style={{ ...small, width: '3.25rem', flex: 'none' }} aria-label="Throws"><option value="">T</option><option>R</option><option>L</option></Select>
        </div>
      </td>
      <td className="px-4 py-2"><TextInput value={v.grad_year} onChange={set('grad_year')} placeholder="Year" maxLength={4} inputMode="numeric" style={small} aria-label="Graduation year" /></td>
      <td className="px-4 py-2" />
    </>
  );
}

// ── Events ───────────────────────────────────────────────────────────────
export function FacilityEventsPage() {
  const { ws, slug, base, reload } = useWorkspace();
  const [editing, setEditing] = useState(null);   // 'new' | event
  const [error, setError] = useState('');
  const canEdit = ws.viewer.can_edit;
  const active = ws.events.filter(e => e.status === 'active');
  const archived = ws.events.filter(e => e.status === 'archived');

  async function save(body) {
    setError('');
    try {
      if (editing === 'new') await api.facilityCreateEvent(slug, body);
      else await api.facilityUpdateEvent(slug, editing.id, body);
      await reload();
      setEditing(null);
    } catch (err) { setError(err.message); }
  }
  async function archive(e, status) {
    try { await api.facilityUpdateEvent(slug, e.id, { status }); await reload(); }
    catch (err) { setError(err.message); }
  }

  const row = e => (
    <Card key={e.id} className="p-5" data-testid={`event-${e.id}`}>
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="min-w-0">
          <p className="text-base font-bold text-white flex items-center gap-2">
            {e.name}
            {e.tournament && <Chip tone="#c4b5fd" bg="rgba(196, 181, 253, 0.12)" tip={`Linked by Diamond Metrics to ${e.tournament.name}`}><Trophy size={11} aria-hidden="true" />Tournament</Chip>}
          </p>
          <p className="text-xs mt-1" style={muted}>{[e.start_date && `${fmtDate(e.start_date)}${e.end_date && e.end_date !== e.start_date ? ` – ${fmtDate(e.end_date)}` : ''}`, e.location].filter(Boolean).join(' · ') || 'No dates yet'}</p>
        </div>
        <div className="flex items-center gap-3">
          <Link to={`${base}?event=${e.id}`} className="text-xs font-bold hover:underline" style={{ color: '#38bdf8' }}>{e.games} game{e.games === 1 ? '' : 's'}</Link>
          {canEdit && <TextButton onClick={() => setEditing(e)}>Edit</TextButton>}
          {canEdit && (e.status === 'active'
            ? <Tooltip content="Archive — hides it from new games"><button type="button" aria-label={`Archive ${e.name}`} className="p-1 cursor-pointer" style={faint} onClick={() => archive(e, 'archived')}><Archive size={14} /></button></Tooltip>
            : <TextButton tone="#38bdf8" onClick={() => archive(e, 'active')}>Restore</TextButton>)}
        </div>
      </div>
      {e.teams.length > 0 && (
        <div className="flex gap-1.5 flex-wrap mt-3">
          {e.teams.map(t => <Chip key={t.team_id} tone="#cfe8ff">{t.name}{t.division && !t.name.toLowerCase().includes(t.division.toLowerCase()) ? <span style={faint}> · {t.division}</span> : ''}</Chip>)}
        </div>
      )}
    </Card>
  );

  return (
    <div data-testid="facility-events">
      <PageTitle title="Events" hint="Tournaments, showcases and league weekends. Every game belongs to one."
        actions={canEdit && !editing && <PrimaryButton type="button" onClick={() => setEditing('new')}><span className="inline-flex items-center gap-1.5"><Plus size={16} aria-hidden="true" />New event</span></PrimaryButton>} />
      <ErrorNote>{error}</ErrorNote>
      {editing && <EventForm teams={ws.teams.filter(t => isActive(t) || editing.teams?.some(x => x.team_id === t.id))} event={editing === 'new' ? null : editing} onSave={save} onCancel={() => { setEditing(null); setError(''); }} />}
      <div className="flex flex-col gap-3">
        {active.length === 0 && !editing && <Card className="p-10 text-center"><p className="text-sm" style={muted}>No events yet.</p></Card>}
        {active.map(row)}
      </div>
      {archived.length > 0 && (
        <details className="mt-6">
          <summary className="text-xs font-bold cursor-pointer" style={muted}>Archived ({archived.length})</summary>
          <div className="flex flex-col gap-3 mt-3">{archived.map(row)}</div>
        </details>
      )}
    </div>
  );
}

function EventForm({ teams, event, onSave, onCancel }) {
  const [v, setV] = useState(() => ({
    name: event?.name || '', start_date: event?.start_date || '', end_date: event?.end_date || '', location: event?.location || '',
    teams: Object.fromEntries((event?.teams || []).map(t => [t.team_id, t.division || ''])),
  }));
  const [busy, setBusy] = useState(false);
  const set = k => e => setV(x => ({ ...x, [k]: e.target.value }));
  const toggle = t => setV(x => {
    const next = { ...x.teams };
    if (t.id in next) delete next[t.id]; else next[t.id] = t.age_group || '';
    return { ...x, teams: next };
  });
  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    await onSave({ ...v, teams: Object.entries(v.teams).map(([team_id, division]) => ({ team_id: Number(team_id), division })) });
    setBusy(false);
  }
  return (
    <Card className="p-5 mb-6" data-testid="event-form">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <div className="grid grid-cols-1 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)] gap-3">
          <Field label="Name"><TextInput value={v.name} onChange={set('name')} required maxLength={120} placeholder="Winter Classic" /></Field>
          <Field label="Starts"><TextInput type="date" value={v.start_date} onChange={set('start_date')} /></Field>
          <Field label="Ends"><TextInput type="date" value={v.end_date} onChange={set('end_date')} /></Field>
        </div>
        <Field label="Location"><TextInput value={v.location} onChange={set('location')} maxLength={120} placeholder="Optional" /></Field>
        <div>
          <p className="text-xs font-bold mb-2" style={{ color: '#cfe8ff' }}>Your teams playing</p>
          <div className="flex flex-col gap-1.5">
            {teams.map(t => (
              <div key={t.id} className="flex items-center gap-3">
                <label className="flex items-center gap-2 text-sm cursor-pointer w-56" style={{ color: '#cbd5e1' }}>
                  <input type="checkbox" checked={t.id in v.teams} onChange={() => toggle(t)} className="w-4 h-4 accent-sky-400" />{teamLabel(t)}
                </label>
                {t.id in v.teams && <div className="w-36"><TextInput value={v.teams[t.id]} onChange={e => setV(x => ({ ...x, teams: { ...x.teams, [t.id]: e.target.value } }))} placeholder="Division" aria-label={`${t.name} division`} style={{ padding: '6px 8px' }} /></div>}
              </div>
            ))}
          </div>
        </div>
        <div className="flex gap-2">
          <PrimaryButton type="submit" disabled={busy}>{busy ? 'Saving…' : event ? 'Save' : 'Create event'}</PrimaryButton>
          <GhostButton type="button" onClick={onCancel}>Cancel</GhostButton>
        </div>
      </form>
    </Card>
  );
}

// ── People ───────────────────────────────────────────────────────────────
export function FacilityPeoplePage() {
  const { ws, slug, reload } = useWorkspace();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('member');
  const [error, setError] = useState('');
  const [fresh, setFresh] = useState(null);   // { email, token, reset }
  const manage = ws.viewer.can_manage_users;

  async function run(fn, after) {
    setError('');
    try { const r = await fn(); after?.(r); await reload(); }
    catch (err) { setError(err.message); }
  }

  return (
    <div className="max-w-3xl" data-testid="facility-people">
      <PageTitle title="People" hint="Everyone here sees and edits the same teams, events and games. Removing someone ends their access at once; their work stays." />
      <ErrorNote>{error}</ErrorNote>
      {fresh && (
        <Banner tone="success" className="mb-4" title={fresh.token ? (fresh.reset ? 'Reset link ready' : 'Invite ready') : `${fresh.email} added`}
          actions={fresh.token && <CopyLink token={fresh.token} reset={fresh.reset} />}>
          {fresh.token ? `Send ${fresh.email} the link — it ${fresh.reset ? 'lets them set a new password' : 'creates their login'}.` : 'They already have a Diamond Metrics login and can sign in now.'}
        </Banner>
      )}
      {manage && (
        <Card className="p-5 mb-6">
          <form className="flex flex-wrap gap-3 items-end" onSubmit={e => { e.preventDefault(); run(() => api.facilityAddUser(slug, { email, role }), r => { setFresh({ email, token: r.token, reset: false }); setEmail(''); }); }}>
            <div className="flex-1 min-w-[14rem]"><Field label="Email"><TextInput type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="coach@example.com" /></Field></div>
            <div className="w-40"><Field label="Role" hint="Admins can also manage teams, parent emails and people. Everyone can edit games and rosters."><Select value={role} onChange={e => setRole(e.target.value)}><option value="member">Member</option><option value="admin">Facility admin</option></Select></Field></div>
            <PrimaryButton type="submit">Add person</PrimaryButton>
          </form>
        </Card>
      )}
      <Card className="px-5 py-2">
        {ws.users.map(u => (
          <div key={u.id} className="py-3 border-t first:border-t-0 flex items-center justify-between gap-3 flex-wrap" style={line} data-testid={`user-${u.id}`}>
            <div className="min-w-0">
              <p className="text-sm font-bold text-white">{u.name || u.email}{u.email === ws.viewer.email && <span className="font-normal" style={faint}> (you)</span>}</p>
              <p className="text-xs" style={faint}>{u.name ? u.email : ''}{u.name ? ' · ' : ''}{u.claimed ? `added ${fmtDate(u.added_at)}` : 'hasn’t signed in yet'}</p>
            </div>
            <div className="flex items-center gap-3">
              {manage && u.link && <CopyLink token={u.link.token} reset={u.link.reset} />}
              {manage && u.email !== ws.viewer.email ? (
                <div className="w-36"><Select value={u.role} onChange={e => run(() => api.facilityUpdateUser(slug, u.id, e.target.value))} aria-label={`${u.email} role`} style={{ padding: '5px 8px' }}>
                  <option value="member">Member</option><option value="admin">Facility admin</option>
                </Select></div>
              ) : <Chip tone={u.role === 'admin' ? '#38bdf8' : '#94a3b8'} bg={u.role === 'admin' ? 'rgba(56, 189, 248, 0.12)' : undefined}>{u.role_label}</Chip>}
              {manage && u.email !== ws.viewer.email && (
                <>
                  <Tooltip content={u.claimed ? 'Make a link to set a new password' : 'Make a new invite link'}>
                    <TextButton onClick={() => run(() => api.facilityReissueUser(slug, u.id), r => setFresh({ email: u.email, token: r.token, reset: r.reset }))}>New link</TextButton>
                  </Tooltip>
                  <TextButton tone="#f87171" onClick={() => window.confirm(`Remove ${u.email}? Their access ends now; games and rosters they entered stay.`) && run(() => api.facilityRemoveUser(slug, u.id))}>Remove</TextButton>
                </>
              )}
            </div>
          </div>
        ))}
      </Card>
    </div>
  );
}

// Staff portal → the workspaces this login belongs to.
export function FacilityCards({ facilities }) {
  if (!facilities?.length) return null;
  return (
    <div className="grid sm:grid-cols-2 gap-4 mb-6" data-testid="staff-facilities">
      {facilities.map(f => (
        <Link key={f.id} to={`/facility/${f.slug}`} className="block rounded-2xl border p-5 hover:bg-slate-800/40 transition-colors" style={{ backgroundColor: 'rgba(15, 23, 42, 0.78)', borderColor: '#1e3a5f' }}>
          <p className="text-xs font-bold uppercase tracking-widest mb-1" style={{ color: '#38bdf8' }}>Upload workspace</p>
          <p className="text-lg font-bold text-white">{f.name}</p>
          <p className="text-xs mt-2 inline-flex items-center gap-1.5" style={muted}><Upload size={13} aria-hidden="true" />Games, rosters and footage{f.role === 'admin' ? ' · admin' : ''}</p>
        </Link>
      ))}
    </div>
  );
}

