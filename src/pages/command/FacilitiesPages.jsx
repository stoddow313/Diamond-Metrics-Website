// Command → Facilities: set up a facility upload workspace without code —
// its portal address, people, teams (with confirmed identities), events
// linked to tournaments, and known history. docs/COMMAND_OPS.md §3.26.
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Building2, ExternalLink, Users, Film, Plus } from 'lucide-react';
import { api } from '../../lib/api';
import { fmtDate, fmtDateTime, timeAgo } from '../../lib/intake';
import { Field, TextInput, Select, PrimaryButton, GhostButton, ErrorNote } from '../../components/admin/ui';
import { Tooltip, InfoTip } from '../../components/Tooltip';
import { TextArea } from '../intake/ui';
import { StageChip, Tag, Panel, Toast } from './intakeShared';
import ClaimLinksTab from './ClaimLinksTab';
import { Verified, CopyLink, TextButton, FilterChips } from '../facility/shared';
import { muted, faint, line, when, matchup, fullName, teamLabel } from '../facility/format';

const STATUS_TONE = { active: '#4ade80', paused: '#fbbf24', archived: '#64748b' };
const CONFIDENCE_TONE = { high: '#4ade80', medium: '#fbbf24', low: '#94a3b8' };

export function FacilitiesListPage() {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ name: '', slug: '', contact_name: '', contact_email: '', billing: 'agreement', organization_id: '' });

  useEffect(() => { api.commandFacilities().then(setData).catch(err => setError(err.message)); }, []);

  async function create(e) {
    e.preventDefault();
    setError('');
    try { const { facility } = await api.commandCreateFacility(form); navigate(`/command/facilities/${facility.id}`); }
    catch (err) { setError(err.message); }
  }
  const set = k => e => setForm(f => ({ ...f, [k]: e.target.value }));

  return (
    <div data-testid="facilities-list">
      <div className="flex items-center justify-between mb-5 gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <h1 className="text-2xl font-bold text-white">Facilities</h1>
          <InfoTip label="About facilities" size={16}>Upload workspaces for clubs and facilities: their people, teams, rosters and events in one place. Every game they submit lands in the intake queue.</InfoTip>
        </div>
        {data?.can_manage && !creating && <PrimaryButton type="button" onClick={() => setCreating(true)}><span className="inline-flex items-center gap-1.5"><Plus size={16} aria-hidden="true" />New facility</span></PrimaryButton>}
      </div>
      <ErrorNote>{error}</ErrorNote>
      {creating && (
        <Panel title="New facility" className="mb-6">
          <form onSubmit={create} className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
            <Field label="Name"><TextInput required value={form.name} onChange={set('name')} placeholder="GMB Baseball" /></Field>
            <Field label="Portal address" hint="diamondmetrics.ai/facility/… — letters, numbers and dashes. Leave blank to use the name.">
              <TextInput value={form.slug} onChange={set('slug')} placeholder="gmb" />
            </Field>
            <Field label="Billing"><Select value={form.billing} onChange={set('billing')}><option value="agreement">Facility agreement</option><option value="per_game">Per game</option></Select></Field>
            <Field label="Contact name"><TextInput value={form.contact_name} onChange={set('contact_name')} /></Field>
            <Field label="Contact email"><TextInput type="email" value={form.contact_email} onChange={set('contact_email')} /></Field>
            {data.organizations.length > 0 && (
              <Field label="Existing organization" hint="Use one that is already in Diamond Metrics, or leave blank to create one.">
                <Select value={form.organization_id} onChange={set('organization_id')}>
                  <option value="">Create a new one</option>
                  {data.organizations.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
                </Select>
              </Field>
            )}
            <div className="flex gap-2 md:col-span-3">
              <PrimaryButton type="submit">Create</PrimaryButton>
              <GhostButton type="button" onClick={() => setCreating(false)}>Cancel</GhostButton>
            </div>
          </form>
        </Panel>
      )}
      {!data ? <p style={muted}>Loading…</p> : data.facilities.length === 0 ? (
        <Panel><p className="text-sm text-center py-6" style={muted}>No facilities yet.</p></Panel>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {data.facilities.map(f => (
            <Link key={f.id} to={`/command/facilities/${f.id}`} className="block rounded-2xl border p-5 hover:bg-slate-800/40 transition-colors" style={{ backgroundColor: 'rgba(15, 23, 42, 0.78)', borderColor: '#1e3a5f' }} data-testid={`facility-${f.slug}`}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-base font-bold text-white">{f.name}</p>
                  <p className="text-xs font-mono mt-0.5" style={faint}>/facility/{f.slug}</p>
                </div>
                <Tag color={STATUS_TONE[f.status]}>{f.status}</Tag>
              </div>
              <p className="text-xs mt-3 flex items-center gap-3 flex-wrap" style={muted}>
                <span>{f.teams} team{f.teams === 1 ? '' : 's'}</span>
                <span className="inline-flex items-center gap-1"><Users size={12} aria-hidden="true" />{f.users}</span>
                <span className="inline-flex items-center gap-1"><Film size={12} aria-hidden="true" />{f.games} games{f.open_games ? ` · ${f.open_games} open` : ''}</span>
                {f.last_activity && <span style={faint}>active {timeAgo(f.last_activity)}</span>}
              </p>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

const TABS = [
  { key: 'games', label: 'Games' },
  { key: 'teams', label: 'Teams & identity' },
  { key: 'claims', label: 'Claim links', manage: true },
  { key: 'events', label: 'Events' },
  { key: 'people', label: 'People' },
  { key: 'history', label: 'History' },
  { key: 'settings', label: 'Settings' },
];

export function FacilityAdminPage() {
  const { facilityId } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') || 'games';
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState(null);

  const load = useCallback(() => api.commandFacility(facilityId).then(setData).catch(err => setError(err.message)), [facilityId]);
  useEffect(() => { load(); }, [load]);

  // Run a change; take the fresh overview when the route returns one.
  const act = useCallback(async (fn, ok) => {
    try {
      const r = await fn();
      if (r?.facility && r.users) setData(d => ({ ...d, ...r })); else await load();
      if (ok) setToast({ message: typeof ok === 'function' ? ok(r) : ok });
      return r || true;
    } catch (err) { setToast({ message: err.message, tone: 'error' }); return null; }
  }, [load]);

  if (error) return <ErrorNote>{error}</ErrorNote>;
  if (!data) return <p style={muted}>Loading…</p>;
  const f = data.facility;
  const can = data.can_manage;

  return (
    <div data-testid="facility-admin">
      <Link to="/command/facilities" className="text-xs hover:underline" style={faint}>← Facilities</Link>
      <div className="flex items-start justify-between gap-3 flex-wrap mt-1 mb-5">
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center gap-2"><Building2 size={22} style={{ color: '#38bdf8' }} aria-hidden="true" />{f.name}<Tag color={STATUS_TONE[f.status]}>{f.status}</Tag></h1>
          <p className="text-xs mt-1 font-mono" style={faint}>/facility/{f.slug}{f.organization_name !== f.name ? <span className="font-sans"> · {f.organization_name}</span> : ''}</p>
        </div>
        <a href={`/facility/${f.slug}`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-sm font-bold hover:underline" style={{ color: '#38bdf8' }}>Open workspace <ExternalLink size={14} aria-hidden="true" /></a>
      </div>

      <div className="mb-5">
        <FilterChips label="Section" value={tab} onChange={k => setParams(k === 'games' ? {} : { tab: k }, { replace: true })}
          items={TABS.filter(t => can || !t.manage).map(t => ({ ...t, n: { games: data.games.length, teams: data.teams.length, claims: data.claims_ready, events: data.events.length, people: data.users.length, history: data.history.length }[t.key] }))} />
      </div>

      {tab === 'games' && <GamesTab data={data} />}
      {tab === 'teams' && <TeamsTab data={data} act={act} can={can} />}
      {tab === 'claims' && can && <ClaimLinksTab facilityId={f.id} teams={data.teams} onChanged={load} onTeams={() => setParams({ tab: 'teams' }, { replace: true })} />}
      {tab === 'events' && <EventsTab data={data} act={act} can={can} />}
      {tab === 'people' && <PeopleTab data={data} act={act} can={can} />}
      {tab === 'history' && <HistoryTab data={data} act={act} can={can} />}
      {tab === 'settings' && <SettingsTab data={data} act={act} can={can} />}
      <Toast message={toast?.message} tone={toast?.tone} onClose={() => setToast(null)} />
    </div>
  );
}

function GamesTab({ data }) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_18rem] gap-6 items-start">
      <Panel title="Games" hint="Each opens its intake record, where identity, consent and the job are handled.">
        {data.games.length === 0 ? <p className="text-sm" style={muted}>No games yet.</p> : data.games.map(g => (
          <Link key={g.id} to={`/command/intake/${g.submission_id}`} className="py-2.5 border-t first:border-t-0 flex items-center justify-between gap-3 flex-wrap hover:bg-slate-800/30 -mx-2 px-2 rounded" style={line} data-testid={`fgame-${g.id}`}>
            <div className="min-w-0">
              <p className="text-sm font-bold text-white">{matchup(g) || 'Teams not chosen'}</p>
              <p className="text-xs" style={faint}>{[g.public_id, when(g), g.event?.name].filter(Boolean).join(' · ')}</p>
            </div>
            <span className="flex items-center gap-2">
              {g.job_id && <span className="text-xs" style={{ color: '#38bdf8' }}>Job #{g.job_id}</span>}
              <StageChip stage={g.stage} focusable={false} facility />
            </span>
          </Link>
        ))}
      </Panel>
      <Panel title="Activity">
        <ol className="flex flex-col gap-2.5 max-h-[32rem] overflow-y-auto">
          {data.activity.map(a => (
            <li key={a.id} className="text-xs" style={muted}>
              <span className="font-bold" style={{ color: a.actor_kind === 'internal' ? '#fbbf24' : '#cfe8ff' }}>{a.actor_name || 'System'}</span> · {a.message}
              <span className="block" style={faint}>{fmtDateTime(a.created_at)}</span>
            </li>
          ))}
        </ol>
      </Panel>
    </div>
  );
}

// ── Teams & identity ─────────────────────────────────────────────────────
function TeamsTab({ data, act, can }) {
  const [open, setOpen] = useState(null);
  const [pick, setPick] = useState('');
  const [fresh, setFresh] = useState({ name: '', age_group: '' });
  const linked = new Set(data.teams.map(t => t.id));
  return (
    <div className="flex flex-col gap-6">
      {can && (
        <Panel title="Add a team" hint="Linking an existing team copies its current roster in as confirmed players. Nothing is matched by name.">
          <div className="flex flex-wrap gap-6 items-end">
            <div className="flex gap-2 items-end">
              <div className="w-72"><Field label="Existing team"><Select value={pick} onChange={e => setPick(e.target.value)}>
                <option value="">Choose…</option>
                {data.all_teams.filter(t => !linked.has(t.id)).map(t => <option key={t.id} value={t.id}>{t.name}{t.age_group ? ` · ${t.age_group}` : ''} — {t.organization_name}</option>)}
              </Select></Field></div>
              <GhostButton type="button" disabled={!pick} onClick={() => act(() => api.commandFacilityAddTeam(data.facility.id, { team_id: Number(pick) }), r => `Team linked${r.copied ? ` · ${r.copied} players copied` : ''}`).then(() => setPick(''))}>Link</GhostButton>
            </div>
            <div className="flex gap-2 items-end">
              <div className="w-48"><Field label="Or a new team"><TextInput value={fresh.name} onChange={e => setFresh(x => ({ ...x, name: e.target.value }))} placeholder="GMB 12U" /></Field></div>
              <div className="w-24"><Field label="Age"><TextInput value={fresh.age_group} onChange={e => setFresh(x => ({ ...x, age_group: e.target.value }))} placeholder="12U" /></Field></div>
              <GhostButton type="button" disabled={!fresh.name.trim()} onClick={() => act(() => api.commandFacilityAddTeam(data.facility.id, { new_team: fresh }), 'Team created').then(() => setFresh({ name: '', age_group: '' }))}>Create</GhostButton>
            </div>
          </div>
        </Panel>
      )}
      {data.teams.map(t => (
        <Panel key={t.id} title={<span className="inline-flex items-center gap-2">{teamLabel(t)}{t.status === 'archived' && <Tag>archived</Tag>}{t.name !== t.record_name && <Tooltip content="This facility’s own name for a team others use too. The team record keeps its name."><span className="text-xs font-normal normal-case tracking-normal" style={faint}>record: {t.record_name}</span></Tooltip>}</span>} testId={`fteam-${t.id}`}
          aside={<span className="flex items-center gap-3 text-xs">
            <span style={muted}>{t.players} players · <span style={{ color: t.confirmed === t.players ? '#4ade80' : '#fbbf24' }}>{t.confirmed} confirmed</span></span>
            <TextButton tone="#38bdf8" onClick={() => setOpen(open === t.id ? null : t.id)}>{open === t.id ? 'Close' : 'Roster & identity'}</TextButton>
            {can && <TextButton onClick={() => window.confirm(`Unlink ${t.name}? Its roster and games stay with the facility.`) && act(() => api.commandFacilityRemoveTeam(data.facility.id, t.id), 'Team unlinked')}>Unlink</TextButton>}
          </span>}>
          {open === t.id && <RosterIdentity facilityId={data.facility.id} teamId={t.id} can={can} onChanged={() => act(async () => null)} />}
        </Panel>
      ))}
    </div>
  );
}

function RosterIdentity({ facilityId, teamId, can, onChanged }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState({});
  useEffect(() => { api.commandFacilityRoster(facilityId, teamId).then(r => setRows(r.roster)).catch(err => setError(err.message)); }, [facilityId, teamId]);

  async function decide(r, body) {
    if (body.action === 'new_player' && r.candidates.some(c => c.confidence !== 'low')) {
      const note = window.prompt('There are possible matches. Why is none of them this player?');
      if (!note) return;
      body = { ...body, note };
    }
    setBusy(true); setError('');
    try { const res = await api.commandFacilityIdentity(r.id, body); setRows(res.roster); onChanged(); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  if (!rows) return error ? <ErrorNote>{error}</ErrorNote> : <p className="text-sm" style={muted}>Loading…</p>;
  return (
    <div>
      <ErrorNote>{error}</ErrorNote>
      {rows.length === 0 && <p className="text-sm" style={muted}>No players.</p>}
      {rows.map(r => (
        <div key={r.id} className="py-2.5 border-t first:border-t-0" style={{ ...line, opacity: r.status === 'removed' ? 0.55 : 1 }} data-testid={`identity-${r.id}`}>
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <p className="text-sm font-bold text-white inline-flex items-center gap-1.5">
              <span className="font-mono text-xs w-7 text-right" style={faint}>{r.jersey ? `#${r.jersey}` : ''}</span>
              {fullName(r)}{r.player_id && <Verified />}
              {r.status === 'removed' && <Tag>removed</Tag>}
              <span className="font-normal text-xs" style={faint}>{[r.positions, r.grad_year && `class of ${r.grad_year}`].filter(Boolean).join(' · ')}</span>
            </p>
            {r.player ? (
              <span className="text-xs flex items-center gap-3" style={muted}>
                <Tooltip content={r.confirmed_by_name ? `Confirmed by ${r.confirmed_by_name}${r.confirmed_at ? ` · ${fmtDate(r.confirmed_at)}` : ''}` : 'Copied from the team’s roster'}>
                  <Link to={`/admin/players/${r.player.id}`} className="hover:underline" style={{ color: '#4ade80' }}>Player #{r.player.id} {r.player.first_name} {r.player.last_name}</Link>
                </Tooltip>
                {can && <TextButton disabled={busy} onClick={() => window.confirm('Unlink this roster player from the profile? Games already resolved keep their decision.') && decide(r, { action: 'unlink' })}>Unlink</TextButton>}
              </span>
            ) : can && (
              <span className="flex items-center gap-2 flex-wrap">
                {r.candidates.slice(0, 3).map(c => (
                  <Tooltip key={c.player_id} content={`Score ${c.score} — ${c.reasons.join(' · ')}`}>
                    <button type="button" disabled={busy} onClick={() => decide(r, { action: 'link', player_id: c.player_id })}
                      className="text-xs font-bold px-2 py-0.5 rounded-full border cursor-pointer hover:bg-slate-800 disabled:opacity-50" style={{ borderColor: '#334155', color: '#cfe8ff' }}>
                      Link #{c.player_id} {c.name} <span style={{ color: CONFIDENCE_TONE[c.confidence] }}>· {c.confidence}</span>
                    </button>
                  </Tooltip>
                ))}
                <span className="flex items-center gap-1">
                  <TextInput value={manual[r.id] || ''} onChange={e => setManual(m => ({ ...m, [r.id]: e.target.value.replace(/\D/g, '') }))} placeholder="Player #" aria-label="Player number" style={{ width: '5.5rem', padding: '4px 8px' }} />
                  <TextButton tone="#38bdf8" disabled={busy || !manual[r.id]} onClick={() => decide(r, { action: 'link', player_id: Number(manual[r.id]) })}>Link</TextButton>
                </span>
                <TextButton tone="#38bdf8" disabled={busy} onClick={() => decide(r, { action: 'new_player' })}>New private player</TextButton>
              </span>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

// ── Events ───────────────────────────────────────────────────────────────
function EventsTab({ data, act, can }) {
  return (
    <Panel title="Events" hint="The facility creates its events. Link each to the tournament record it belongs to — that is never done by name automatically.">
      {data.events.length === 0 && <p className="text-sm" style={muted}>No events yet.</p>}
      {data.events.map(e => (
        <div key={e.id} className="py-3 border-t first:border-t-0 flex items-center justify-between gap-3 flex-wrap" style={line} data-testid={`fevent-${e.id}`}>
          <div className="min-w-0">
            <p className="text-sm font-bold text-white">{e.name}{e.status === 'archived' && <span className="ml-2"><Tag>archived</Tag></span>}</p>
            <p className="text-xs" style={faint}>{[e.start_date && fmtDate(e.start_date), e.location, `${e.games} game${e.games === 1 ? '' : 's'}`, e.teams.map(t => t.name).join(', ')].filter(Boolean).join(' · ')}</p>
          </div>
          <div className="w-72">
            <Select value={e.tournament?.id || ''} disabled={!can} aria-label={`${e.name} tournament`}
              onChange={ev => act(() => api.commandFacilityEventTournament(e.id, ev.target.value ? Number(ev.target.value) : null), ev.target.value ? 'Tournament linked' : 'Tournament unlinked')}>
              <option value="">No tournament record</option>
              {data.tournaments.map(t => <option key={t.id} value={t.id}>{t.name}{t.start_date ? ` · ${t.start_date}` : ''}</option>)}
            </Select>
          </div>
        </div>
      ))}
    </Panel>
  );
}

// ── People ───────────────────────────────────────────────────────────────
function PeopleTab({ data, act, can }) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('admin');
  const [fresh, setFresh] = useState(null);
  return (
    <Panel title="People" hint="Each person signs in with their own login. Removing someone ends their access immediately; the games and rosters they entered stay.">
      {can && (
        <form className="flex flex-wrap gap-3 items-end mb-4" onSubmit={async e => {
          e.preventDefault();
          const r = await act(() => api.commandFacilityAddUser(data.facility.id, { email, role }), 'Added');
          if (r) { setFresh({ email, token: r.token, reset: false }); setEmail(''); }
        }}>
          <div className="w-72"><Field label="Email"><TextInput type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="director@example.com" /></Field></div>
          <div className="w-40"><Field label="Role"><Select value={role} onChange={e => setRole(e.target.value)}><option value="admin">Facility admin</option><option value="member">Member</option></Select></Field></div>
          <PrimaryButton type="submit">Add</PrimaryButton>
        </form>
      )}
      {fresh?.token && <p className="text-sm mb-3 flex items-center gap-3 flex-wrap" style={{ color: '#4ade80' }}>Link for {fresh.email}: <CopyLink token={fresh.token} reset={fresh.reset} /></p>}
      {data.users.length === 0 && <p className="text-sm" style={muted}>Nobody yet.</p>}
      {data.users.map(u => (
        <div key={u.id} className="py-2.5 border-t first:border-t-0 flex items-center justify-between gap-3 flex-wrap" style={line} data-testid={`fuser-${u.id}`}>
          <div>
            <p className="text-sm font-bold text-white">{u.name || u.email}</p>
            <p className="text-xs" style={faint}>{u.name ? `${u.email} · ` : ''}{u.claimed ? 'has a login' : 'invite not used yet'}</p>
          </div>
          <div className="flex items-center gap-3">
            {u.link && <CopyLink token={u.link.token} reset={u.link.reset} />}
            <div className="w-36"><Select value={u.role} disabled={!can} onChange={e => act(() => api.commandFacilityUpdateUser(u.id, e.target.value), 'Role updated')} aria-label={`${u.email} role`} style={{ padding: '5px 8px' }}>
              <option value="admin">Facility admin</option><option value="member">Member</option>
            </Select></div>
            {can && <TextButton onClick={async () => { const r = await act(() => api.commandFacilityReissueUser(u.id), 'New link made'); if (r?.token) setFresh({ email: u.email, token: r.token, reset: r.reset }); }}>New link</TextButton>}
            {can && <TextButton tone="#f87171" onClick={() => window.confirm(`Remove ${u.email}? Their access ends now.`) && act(() => api.commandFacilityRemoveUser(u.id), 'Access removed')}>Remove</TextButton>}
          </div>
        </div>
      ))}
    </Panel>
  );
}

// ── History ──────────────────────────────────────────────────────────────
function HistoryTab({ data, act, can }) {
  const [ref, setRef] = useState({ job_id: '', submission: '', event_id: '' });
  return (
    <Panel title="Earlier games" hint="Attach Command jobs or footage submissions from before this workspace. The facility sees them next to its own games.">
      {can && (
        <div className="flex flex-wrap gap-6 items-end mb-4">
          <div className="flex gap-2 items-end">
            <div className="w-28"><Field label="Job #"><TextInput value={ref.job_id} onChange={e => setRef(r => ({ ...r, job_id: e.target.value.replace(/\D/g, '') }))} /></Field></div>
            <div className="w-52"><Field label="Event"><Select value={ref.event_id} onChange={e => setRef(r => ({ ...r, event_id: e.target.value }))}>
              <option value="">None</option>{data.events.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
            </Select></Field></div>
            <GhostButton type="button" disabled={!ref.job_id} onClick={() => act(() => api.commandFacilityLinkHistory(data.facility.id, { job_id: Number(ref.job_id), event_id: ref.event_id || null }), 'Job attached').then(r => r && setRef(x => ({ ...x, job_id: '' })))}>Attach job</GhostButton>
          </div>
          <div className="flex gap-2 items-end">
            <div className="w-44"><Field label="Submission"><TextInput value={ref.submission} onChange={e => setRef(r => ({ ...r, submission: e.target.value }))} placeholder="DM-XXXX-XXXX" /></Field></div>
            <GhostButton type="button" disabled={!ref.submission.trim()} onClick={() => act(() => api.commandFacilityLinkHistory(data.facility.id, { submission: ref.submission.trim() }), 'Submission attached').then(r => r && setRef(x => ({ ...x, submission: '' })))}>Attach</GhostButton>
          </div>
        </div>
      )}
      {data.history.length === 0 && <p className="text-sm" style={muted}>Nothing attached.</p>}
      {data.history.map(h => (
        <div key={`${h.kind}${h.id}`} className="py-2.5 border-t first:border-t-0 flex items-center justify-between gap-3 flex-wrap" style={line}>
          <div>
            <p className="text-sm text-white">
              {h.kind === 'job' ? <Link to={`/command/jobs/${h.job_id}`} className="font-bold hover:underline" style={{ color: '#38bdf8' }}>Job #{h.job_id}</Link>
                : <Link to={`/command/intake/${h.id}`} className="font-bold font-mono text-xs hover:underline" style={{ color: '#38bdf8' }}>{h.public_id}</Link>}
              <span className="ml-2">{[h.game_date && fmtDate(h.game_date), [h.team, h.opponent].filter(Boolean).join(' vs ')].filter(Boolean).join(' · ')}</span>
            </p>
            <p className="text-xs" style={faint}>{[h.event, h.status].filter(Boolean).join(' · ')}</p>
          </div>
          {can && <TextButton onClick={() => act(() => api.commandFacilityUnlinkHistory(data.facility.id, h.kind, h.id), 'Detached')}>Detach</TextButton>}
        </div>
      ))}
    </Panel>
  );
}

// ── Settings ─────────────────────────────────────────────────────────────
function SettingsTab({ data, act, can }) {
  const f = data.facility;
  const [v, setV] = useState({ name: f.name, slug: f.slug, contact_name: f.contact_name, contact_email: f.contact_email, contact_phone: f.contact_phone, package_key: f.package_key, billing: f.billing, status: f.status, notes: f.notes });
  const set = k => e => setV(x => ({ ...x, [k]: e.target.value }));
  return (
    <Panel title="Settings">
      <form className="grid grid-cols-1 md:grid-cols-3 gap-4" onSubmit={e => { e.preventDefault(); act(() => api.commandUpdateFacility(f.id, v), 'Saved'); }}>
        <Field label="Name"><TextInput value={v.name} onChange={set('name')} disabled={!can} /></Field>
        <Field label="Portal address" hint="Changing it breaks links people already have."><TextInput value={v.slug} onChange={set('slug')} disabled={!can} /></Field>
        <Field label="Status" hint="Paused: users can look but not change anything. Archived: users can’t open it.">
          <Select value={v.status} onChange={set('status')} disabled={!can}><option value="active">Active</option><option value="paused">Paused</option><option value="archived">Archived</option></Select>
        </Field>
        <Field label="Contact name"><TextInput value={v.contact_name} onChange={set('contact_name')} disabled={!can} /></Field>
        <Field label="Contact email"><TextInput type="email" value={v.contact_email} onChange={set('contact_email')} disabled={!can} /></Field>
        <Field label="Contact phone"><TextInput value={v.contact_phone} onChange={set('contact_phone')} disabled={!can} /></Field>
        <Field label="Package" hint="Applied to every game the facility submits.">
          <Select value={v.package_key} onChange={set('package_key')} disabled={!can}>{data.packages.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}</Select>
        </Field>
        <Field label="Billing" hint="Under a facility agreement, games need no payment step.">
          <Select value={v.billing} onChange={set('billing')} disabled={!can}>{data.billing.map(b => <option key={b.key} value={b.key}>{b.label}</option>)}</Select>
        </Field>
        <div />
        <div className="md:col-span-3"><Field label="Internal notes"><TextArea value={v.notes} onChange={set('notes')} rows={3} disabled={!can} /></Field></div>
        {can && <div className="md:col-span-3"><PrimaryButton type="submit">Save</PrimaryButton></div>}
      </form>
    </Panel>
  );
}
