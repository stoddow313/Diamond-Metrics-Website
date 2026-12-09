import { useEffect, useMemo, useState } from 'react';
import { Link, Outlet, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../lib/api';
import { uploadFeed, validateUpload } from '../../lib/mediaUpload';
import { roleLabel } from '../../lib/intake';
import BrandMark from '../../components/BrandMark';
import { Field, TextInput, Select, PrimaryButton, GhostButton, ErrorNote } from '../../components/admin/ui';
import { cardStyle } from '../../components/admin/theme';
import PairingPanel from './PairingPanel';
import TournamentLinkPanel from './TournamentLinkPanel';

// Diamond Metrics Command — internal analyst platform (M1: production queue,
// job setup, job detail). Access: admin | analyst | reviewer | fulfillment. Customer
// surfaces never link here. docs/COMMAND_TDR.md is the decision record.

const STATUS_COLORS = {
  not_started: '#64748b', in_progress: '#38bdf8', ready_for_review: '#fbbf24',
  needs_correction: '#f87171', approved: '#4ade80', released: '#4ade80',
  pending: '#64748b', validated: '#4ade80', not_ordered: '#475569',
  // feed pipeline
  uploading: '#94a3b8', queued: '#38bdf8', processing: '#38bdf8', retrying: '#fbbf24',
  ready: '#4ade80', failed: '#f87171', 'failed processing': '#f87171',
};

const fmtSecs = raw => {
  const s = Math.max(0, Math.round(Number(raw) || 0));
  const m = Math.floor(s / 60);
  return m ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
};

// One video feed on the job page. Every pipeline state is legible here:
// what step is running and how far along, a stall warning when the encoder
// goes quiet, and a terminal "Failed processing" with the specific reason
// and a Retry that re-runs against the stored original — no re-upload.
function FeedRow({ feed: f, onRetry }) {
  const p = f.processing;
  const active = ['queued', 'processing', 'retrying'].includes(f.status);
  const failed = f.status === 'failed';
  const running = active && p?.status === 'running';
  const stalled = running && !!p?.stalled;
  const pct = running && p.progress_pct != null ? Math.round(p.progress_pct * 100) : null;
  let step = '';
  if (running) {
    step = p.kind === 'probe'
      ? 'Inspecting media…'
      : `Building review proxy${pct != null ? ` · ${pct}%` : '…'}${p.progress_s && f.duration_s ? ` (${Number(p.progress_s).toFixed(1)}s of ${Number(f.duration_s).toFixed(1)}s)` : ''}`;
  } else if (active) {
    step = f.status === 'retrying' ? 'Waiting to retry…' : 'Queued for processing…';
  }
  const canRetry = failed || stalled || f.status === 'retrying';
  return (
    <div className="py-2.5 border-t" style={{ borderColor: '#1e3a5f' }} data-testid={`feed-${f.id}`}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-bold text-white truncate">
            {f.label} <span className="font-normal text-xs" style={{ color: '#64748b' }}>{f.original_name}</span>
          </p>
          <p className="text-xs" style={{ color: '#64748b' }}>
            {f.width ? `${f.width}×${f.height} · ` : ''}{f.effective_fps ? `${f.effective_fps.toFixed(2)} fps · ` : ''}
            {f.vfr ? 'VFR (normalized in proxy) · ' : ''}{step}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <StatusBadge value={failed ? 'failed processing' : f.status} />
          {f.status === 'ready' && (
            <Link to={`/command/feeds/${f.id}`} className="text-xs font-bold hover:underline" style={{ color: '#38bdf8' }}>Open viewer</Link>
          )}
          {canRetry && <GhostButton onClick={() => onRetry(f)}>Retry processing</GhostButton>}
        </div>
      </div>
      {running && pct != null && (
        <div className="w-full rounded-full h-1.5 overflow-hidden mt-2" style={{ backgroundColor: 'rgba(30, 41, 59, 0.9)' }}>
          <div className="h-1.5 rounded-full transition-all" style={{ width: `${pct}%`, backgroundColor: stalled ? '#fbbf24' : '#38bdf8' }} />
        </div>
      )}
      {stalled && (
        <p className="text-xs mt-1.5" style={{ color: '#fbbf24' }} data-testid="feed-stalled">
          No progress from the encoder for {fmtSecs(p.quiet_s)}. It will be stopped and retried automatically — Retry processing restarts it now.
        </p>
      )}
      {(failed || f.status === 'retrying') && f.error && (
        <p className="text-xs mt-1.5" style={{ color: failed ? '#f87171' : '#fbbf24' }} data-testid="feed-error">
          {failed ? 'Failed processing — ' : ''}{f.error}
        </p>
      )}
    </div>
  );
}

const SHARING_LABELS = { internal: 'Internal only', customer: 'Customer (numbers only in V1)', public: 'Public profile' };

// Game-record sources (roadmap §6): a GameChanger export or a manual box
// score attaches with its raw content preserved, validates against the
// roster (jersey, then name), the analyst resolves what the parser could
// not, and a validated record releases box-score statistics through the
// game-record release — never mixed with measured metrics.
const SOURCE_KINDS = [
  ['gamechanger_export', 'GameChanger export (CSV)'],
  ['postgame_manual', 'Manual box score (CSV)'],
  ['live_internal', 'Live internal scoring'],
];

function GameRecordSources({ job, onChange, setError }) {
  const [attach, setAttach] = useState(null);   // { source_kind, label, raw_import }
  const [busy, setBusy] = useState(false);
  const [resolutions, setResolutions] = useState({});   // sourceId -> { rowKey: playerId|null }
  const sources = job.game_record_sources || [];

  async function readFile(file) {
    if (!file) return;
    const text = await file.text();
    setAttach(a => ({ ...a, raw_import: text, label: a.label || file.name }));
  }

  async function submitAttach(e) {
    e?.preventDefault();
    setError(''); setBusy(true);
    try {
      const { job: updated } = await api.commandAttachGameRecordSource(job.id, attach);
      onChange(updated);
      setAttach(null);
    } catch (err) {
      setError(`Could not attach the source: ${err.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function validate(source) {
    setError(''); setBusy(true);
    try {
      const { job: updated } = await api.commandValidateGameRecordSource(source.id, resolutions[source.id] || {});
      onChange(updated);
    } catch (err) {
      setError(`Validation failed: ${err.message}`);
    } finally {
      setBusy(false);
    }
  }

  const statusColor = { pending_validation: '#94a3b8', validating: '#fbbf24', validated: '#4ade80', rejected: '#f87171' };

  return (
    <section className="rounded-2xl border p-6" style={cardStyle}>
      <h2 className="text-lg font-bold text-white mb-1" style={{ fontSize: '1.125rem' }}>Game record sources</h2>
      {job.game_result && (
        <p className="text-sm mb-2 tabular-nums" style={{ color: '#cfe8ff' }} data-testid="game-result">
          Final · <b style={{ color: job.game_result.winner === 'us' ? '#4ade80' : job.game_result.winner === 'them' ? '#f87171' : '#94a3b8' }}>Us {job.game_result.us_runs} · {job.opponent_label || 'Them'} {job.game_result.them_runs}</b>
          <span className="text-xs ml-2" style={{ color: '#64748b' }}>{job.game_result.final_reason?.replace(/_/g, ' ')} · published with the record{job.game_result.line_score?.innings ? ` · ${job.game_result.line_score.innings} inning${job.game_result.line_score.innings === 1 ? '' : 's'}` : ''}</span>
        </p>
      )}
      <p className="text-xs mb-3" style={{ color: '#64748b' }}>
        GameChanger exports and manual box scores attach here. Raw content is kept verbatim; rows resolve to the roster by jersey, then name; you resolve the rest. A validated record releases box-score statistics on its own track — it never blocks metric release and never mixes with measured metrics.
      </p>
      {sources.length === 0 && <p className="text-sm mb-3" style={{ color: '#94a3b8' }}>No game-record source attached yet.</p>}
      {sources.map(g => {
        const report = g.report;
        const unresolved = report?.unresolved || [];
        const pending = resolutions[g.id] || {};
        return (
          <div key={g.id} className="py-3 border-t" style={{ borderColor: '#1e3a5f' }} data-testid={`source-${g.id}`}>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <p className="text-sm text-white">
                <b>{(SOURCE_KINDS.find(k => k[0] === g.source_kind) || [g.source_kind, g.source_kind.replace(/_/g, ' ')])[1]}</b>{g.label ? ` · ${g.label}` : ''}
                <span className="text-xs" style={{ color: '#475569' }}> · {g.created_by_name || ''} {String(g.created_at).slice(0, 16)} UTC</span>
              </p>
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded" style={{ backgroundColor: 'rgba(30, 41, 59, 0.9)', color: statusColor[g.validation_status] || '#94a3b8' }}>
                  {g.validation_status.replace(/_/g, ' ')}
                </span>
                {g.has_content && g.validation_status !== 'validated' && (
                  <GhostButton onClick={() => validate(g)} disabled={busy}>{report ? 'Re-validate' : 'Validate'}</GhostButton>
                )}
                {g.has_content && g.validation_status === 'validated' && (
                  <GhostButton onClick={() => validate(g)} disabled={busy} title="Re-parse after editing the roster">Re-validate</GhostButton>
                )}
              </div>
            </div>
            {!g.has_content && (
              <p className="text-xs mt-1" style={{ color: '#fbbf24' }}>No content attached — this source is a placeholder note. Attach the export as a new source to validate it.</p>
            )}
            {g.source_kind === 'live_internal' && (
              <p className="text-xs mt-1" style={{ color: '#94a3b8' }}>
                Replayed from the scorebook event log — never stored as a file. It validates itself when the game is marked final, and every correction after release re-releases the box score.{' '}
                <Link to={`/command/jobs/${g.job_id}/scorebook`} className="hover:underline" style={{ color: '#c4b5fd' }}>Open scorebook →</Link>
              </p>
            )}
            {report && (
              <div className="mt-2 text-xs" style={{ color: '#94a3b8' }}>
                <p>
                  {report.blocks.map(b => `${b.group}: ${b.rows} row${b.rows === 1 ? '' : 's'}`).join(' · ')} ·{' '}
                  <b style={{ color: '#cfe8ff' }}>{report.rows.filter(r => r.player_id).length}</b> of {report.rows.length} resolved
                  {report.rows.some(r => r.skipped) ? ` · ${report.rows.filter(r => r.skipped).length} skipped` : ''}
                </p>
                {report.warnings.length > 0 && (
                  <p style={{ color: '#fbbf24' }}>{report.warnings.join(' · ')}</p>
                )}
                {unresolved.length > 0 && (
                  <div className="mt-2 rounded-xl border p-3" style={{ borderColor: 'rgba(251, 191, 36, 0.35)' }} data-testid="unresolved-rows">
                    <p className="font-bold mb-2" style={{ color: '#fbbf24' }}>{unresolved.length} row{unresolved.length === 1 ? '' : 's'} could not be matched to the roster — pick the player, or skip the row (other team, coach, totals).</p>
                    {unresolved.map(r => (
                      <div key={r.key} className="flex items-center gap-2 py-1 flex-wrap">
                        <span className="w-48 truncate" style={{ color: '#cfe8ff' }}>{r.jersey ? `#${r.jersey} ` : ''}{r.name || '(no name)'} <span style={{ color: '#475569' }}>· {r.group} row {r.row}</span></span>
                        <Select
                          value={pending[r.key] === undefined ? '' : (pending[r.key] === null ? 'skip' : String(pending[r.key]))}
                          onChange={e => setResolutions(all => ({ ...all, [g.id]: { ...(all[g.id] || {}), [r.key]: e.target.value === 'skip' ? null : (e.target.value ? Number(e.target.value) : undefined) } }))}
                        >
                          <option value="">— pick player —</option>
                          <option value="skip">Skip this row</option>
                          {(report.roster || []).map(p => <option key={p.id} value={p.id}>{p.jersey ? `#${p.jersey} ` : ''}{p.name}{p.is_guest ? ' · guest' : ''}</option>)}
                        </Select>
                      </div>
                    ))}
                    <PrimaryButton onClick={() => validate(g)} disabled={busy || !Object.keys(pending).length}>Apply and re-validate</PrimaryButton>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}

      {attach ? (
        <form onSubmit={submitAttach} className="mt-3 pt-3 border-t flex flex-col gap-3" style={{ borderColor: '#1e3a5f' }} data-testid="attach-source-form">
          <div className="grid grid-cols-2 gap-3">
            <Field label="Source">
              <Select value={attach.source_kind} onChange={e => setAttach(a => ({ ...a, source_kind: e.target.value }))}>
                {SOURCE_KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </Select>
            </Field>
            <Field label="Label">
              <TextInput value={attach.label} onChange={e => setAttach(a => ({ ...a, label: e.target.value }))} placeholder="GameChanger export — vs Chargers 8/7" />
            </Field>
          </div>
          <label className="inline-block px-4 py-2 rounded-lg text-sm font-bold cursor-pointer self-start" style={{ backgroundColor: 'rgba(30, 41, 59, 0.9)', color: '#cfe8ff' }}>
            Choose CSV file…
            <input type="file" accept=".csv,text/csv" className="hidden" onChange={e => readFile(e.target.files?.[0])} />
          </label>
          <textarea
            value={attach.raw_import}
            onChange={e => setAttach(a => ({ ...a, raw_import: e.target.value }))}
            placeholder="…or paste the export here. Number,Last,First,PA,AB,H,… tables for batting, pitching and fielding are all understood."
            className="w-full rounded-lg border p-2 text-xs font-mono"
            style={{ borderColor: '#334155', backgroundColor: 'rgba(15,23,42,0.9)', color: '#f8fafc', minHeight: 120 }}
          />
          <div className="flex gap-2">
            <PrimaryButton type="submit" disabled={busy || !attach.raw_import.trim()}>Attach source</PrimaryButton>
            <GhostButton type="button" onClick={() => setAttach(null)}>Cancel</GhostButton>
          </div>
        </form>
      ) : (
        <div className="mt-3">
          <GhostButton onClick={() => setAttach({ source_kind: 'gamechanger_export', label: '', raw_import: '' })}>+ Attach GameChanger export or box score</GhostButton>
        </div>
      )}
    </section>
  );
}

function StatusBadge({ value }) {
  return (
    <span
      className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded whitespace-nowrap"
      style={{ backgroundColor: 'rgba(30, 41, 59, 0.9)', color: STATUS_COLORS[value] || '#94a3b8' }}
    >
      {String(value).replace(/_/g, ' ')}
    </span>
  );
}

function MethodChip({ method }) {
  const colors = { radar_verified: '#4ade80', frame_timed: '#38bdf8', video_estimated: '#fbbf24', manual: '#94a3b8', scorebook_derived: '#94a3b8' };
  return (
    <span className="text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded" style={{ backgroundColor: 'rgba(30, 41, 59, 0.9)', color: colors[method] || '#94a3b8' }}>
      {String(method).replace(/_/g, ' ')}
    </span>
  );
}

export function CommandLayout() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  return (
    <div className="min-h-screen" style={{ background: 'linear-gradient(180deg, #06122b 0%, #081a3d 100%)' }}>
      <header className="border-b" style={{ borderColor: '#1e3a5f', backgroundColor: 'rgba(6, 18, 43, 0.9)' }}>
        <div className="max-w-6xl mx-auto px-4 py-4 flex items-center justify-between">
          <div className="flex items-center gap-4 min-w-0">
            <Link to="/command"><BrandMark /></Link>
            <span className="text-xs font-bold tracking-widest uppercase px-2 py-1 rounded" style={{ backgroundColor: 'rgba(251, 191, 36, 0.12)', color: '#fbbf24' }}>
              Command
            </span>
            {/* When the links do not fit they wrap to a second row rather than overlapping the account or pushing the page sideways. */}
            <nav className="hidden md:flex flex-wrap items-center gap-x-3 gap-y-1 text-sm font-bold whitespace-nowrap">
              <Link to="/command/intake" className="hover:underline" style={{ color: '#cfe8ff' }}>Intake</Link>
              <Link to="/command/facilities" className="hover:underline" style={{ color: '#cfe8ff' }}>Facilities</Link>
              <Link to="/command/tournament-orders" className="hover:underline" style={{ color: '#cfe8ff' }}>Tournament orders</Link>
              <Link to="/command/events" className="hover:underline" style={{ color: '#cfe8ff' }}>Events</Link>
              <Link to="/command" className="hover:underline" style={{ color: '#cfe8ff' }}>Production Queue</Link>
              <Link to="/command/new" className="hover:underline" style={{ color: '#cfe8ff' }}>New Job</Link>
              <Link to="/command/bulk" className="hover:underline" style={{ color: '#cfe8ff' }}>Bulk</Link>
              <Link to="/command/ops" className="hover:underline" style={{ color: '#cfe8ff' }}>Operations</Link>
              {user?.role === 'admin' && <Link to="/command/team" className="hover:underline" style={{ color: '#cfe8ff' }}>Team</Link>}
              {user?.role === 'admin' && <Link to="/admin" className="hover:underline" style={{ color: '#64748b' }}>Admin ↗</Link>}
            </nav>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <span className="text-sm hidden xl:inline whitespace-nowrap" style={{ color: '#94a3b8' }}>
              {user?.name || user?.email} · <span className="uppercase text-xs font-bold" style={{ color: '#38bdf8' }}>{user?.role}</span>
            </span>
            <button
              onClick={async () => { await logout(); navigate('/login'); }}
              className="text-sm font-bold px-4 py-2 rounded-xl border cursor-pointer hover:bg-slate-800 whitespace-nowrap"
              style={{ borderColor: '#334155', color: '#cfe8ff' }}
            >
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main className="max-w-6xl mx-auto px-4 py-8" style={{ display: 'block' }}>
        <Outlet />
      </main>
    </div>
  );
}

export function ProductionQueuePage() {
  const [data, setData] = useState(null);
  const [boot, setBoot] = useState(null);
  const [error, setError] = useState('');
  const [filters, setFilters] = useState({ status: '', analyst: '' });
  const navigate = useNavigate();

  useEffect(() => {
    Promise.all([api.commandJobs(filters), boot ? Promise.resolve(boot) : api.commandBootstrap()])
      .then(([jobs, bootstrap]) => { setData(jobs.jobs); setBoot(bootstrap); })
      .catch(err => setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters.status, filters.analyst]);

  const age = iso => {
    const days = Math.floor((Date.now() - new Date(iso + 'Z').getTime()) / 86400000);
    return days <= 0 ? 'today' : `${days}d`;
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-6 gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-white">Production queue</h1>
          <p className="text-sm mt-1" style={{ color: '#94a3b8' }}>
            Every analysis job, its order, and where it stands. Metric release and game record advance independently.
          </p>
        </div>
        <div className="flex gap-2">
          <Select value={filters.status} onChange={e => setFilters(f => ({ ...f, status: e.target.value }))}>
            <option value="">All statuses</option>
            {(boot?.states?.metric_release || []).map(s => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}
          </Select>
          <Select value={filters.analyst} onChange={e => setFilters(f => ({ ...f, analyst: e.target.value }))}>
            <option value="">All analysts</option>
            {(boot?.analysts || []).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </Select>
        </div>
      </div>

      <ErrorNote>{error}</ErrorNote>

      {data === null ? (
        <p style={{ color: '#94a3b8' }}>Loading queue…</p>
      ) : data.length === 0 ? (
        <div className="rounded-2xl border p-10 text-center" style={cardStyle}>
          <p className="text-white font-bold mb-1">No jobs in the queue</p>
          <p className="text-sm" style={{ color: '#94a3b8' }}>Create the first analysis job to start production.</p>
          <Link to="/command/new" className="inline-block mt-4 px-4 py-2 rounded-lg text-sm font-bold" style={{ backgroundColor: '#38bdf8', color: '#06122b' }}>+ New Job</Link>
        </div>
      ) : (
        <div className="rounded-2xl border overflow-hidden" style={cardStyle}>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wider" style={{ color: '#64748b' }}>
                <th className="px-4 py-3">Job</th>
                <th className="px-4 py-3">Package</th>
                <th className="px-4 py-3">Metrics</th>
                <th className="px-4 py-3">Metric release</th>
                <th className="px-4 py-3">Game record</th>
                <th className="px-4 py-3">Analyst</th>
                <th className="px-4 py-3">Age</th>
                <th className="px-4 py-3">Blocker</th>
              </tr>
            </thead>
            <tbody>
              {data.map(j => (
                <tr key={j.id} className="border-t cursor-pointer hover:bg-slate-800/40" style={{ borderColor: '#1e3a5f' }}
                  onClick={() => navigate(`/command/jobs/${j.id}`)}>
                  <td className="px-4 py-3">
                    <p className="font-bold text-white">
                      {j.team_name}{j.opponent_label ? ` vs ${j.opponent_label}` : ''}
                      {!!j.synthetic && (
                        <span className="ml-2 text-[9px] font-bold uppercase tracking-widest px-1.5 py-0.5 rounded align-middle"
                          style={{ backgroundColor: 'rgba(251, 191, 36, 0.15)', color: '#fbbf24' }}>synthetic</span>
                      )}
                    </p>
                    <p className="text-xs" style={{ color: '#64748b' }}>{j.game_date}{j.tournament_name ? ` · ${j.tournament_name}` : ''}{j.game_type === 'pro_day' ? ' · Pro Day' : ''}</p>
                  </td>
                  <td className="px-4 py-3" style={{ color: '#cfe8ff' }}>{j.order_label}</td>
                  <td className="px-4 py-3" style={{ color: '#94a3b8' }}>{j.requirement_count}</td>
                  <td className="px-4 py-3"><StatusBadge value={j.metric_release_status} /></td>
                  <td className="px-4 py-3"><StatusBadge value={j.game_record_status} /></td>
                  <td className="px-4 py-3" style={{ color: '#cfe8ff' }}>{j.assigned_name || <span style={{ color: '#475569' }}>unassigned</span>}</td>
                  <td className="px-4 py-3" style={{ color: '#94a3b8' }}>{age(j.created_at)}</td>
                  <td className="px-4 py-3 text-xs" style={{ color: j.blocker_reason ? '#f87171' : '#475569' }}>{j.blocker_reason || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function NewJobPage() {
  const [boot, setBoot] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    package_key: 'rookie', team_id: '', opponent_label: '', tournament_game_id: '',
    game_date: '', game_type: 'game', event_label: '', assigned_to: '', due_date: '', regulation_innings: 7,
    media_consent: true, sharing_scope: 'internal', notes: '', contact_email: '', synthetic: false,
  });
  const navigate = useNavigate();

  useEffect(() => { api.commandBootstrap().then(setBoot).catch(err => setError(err.message)); }, []);

  const activeRegistry = useMemo(() => (boot?.registry || []).filter(r => r.active), [boot]);
  const pkg = boot?.packages?.find(p => p.key === form.package_key);
  const requirementPreview = useMemo(() => {
    if (!pkg) return [];
    return pkg.metric_codes
      .map(code => activeRegistry.find(r => r.metric_code === code))
      .filter(Boolean);
  }, [pkg, activeRegistry]);

  // Selecting a shared tournament game auto-fills date and opponent.
  function selectTournamentGame(id) {
    const tg = boot?.tournament_games?.find(g => String(g.id) === String(id));
    if (!tg) { setForm(f => ({ ...f, tournament_game_id: '' })); return; }
    const home = boot.teams.find(t => t.id === tg.home_team_id);
    const teamId = form.team_id || home?.id || '';
    const opponent = Number(teamId) === tg.home_team_id ? tg.away_team_name : tg.home_team_name;
    setForm(f => ({ ...f, tournament_game_id: id, game_date: tg.game_date, team_id: teamId, opponent_label: opponent }));
  }

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { job } = await api.commandCreateJob({
        ...form,
        team_id: Number(form.team_id),
        tournament_game_id: form.tournament_game_id ? Number(form.tournament_game_id) : null,
        assigned_to: form.assigned_to ? Number(form.assigned_to) : null,
      });
      navigate(`/command/jobs/${job.id}`);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  if (!boot) return <p style={{ color: '#94a3b8' }}>{error || 'Loading…'}</p>;

  return (
    <div>
      <h1 className="text-2xl font-bold text-white mb-1">Create analysis job</h1>
      <p className="text-sm mb-6" style={{ color: '#94a3b8' }}>
        Jobs bind to existing teams and shared games — never duplicate records. The order activates only the purchased metric requirements.
      </p>
      <ErrorNote>{error}</ErrorNote>

      <form onSubmit={submit} className="flex flex-col gap-6">
        <section className="rounded-2xl border p-6" style={cardStyle}>
          <h2 className="text-lg font-bold text-white mb-4" style={{ fontSize: '1.125rem' }}>Game</h2>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
            <Field label="Team">
              <Select value={form.team_id} onChange={e => setForm(f => ({ ...f, team_id: e.target.value }))} required>
                <option value="">—</option>
                {boot.teams.map(t => <option key={t.id} value={t.id}>{t.name} ({t.age_group || t.organization_name})</option>)}
              </Select>
            </Field>
            <Field label="Linked tournament game (optional)">
              <Select value={form.tournament_game_id} onChange={e => selectTournamentGame(e.target.value)}>
                <option value="">— standalone game —</option>
                {boot.tournament_games.map(g => <option key={g.id} value={g.id}>{g.game_date} · {g.home_team_name} vs {g.away_team_name}</option>)}
              </Select>
            </Field>
            <Field label="Opponent label">
              <TextInput value={form.opponent_label} onChange={e => setForm(f => ({ ...f, opponent_label: e.target.value }))} placeholder="CC Chargers" />
            </Field>
            <Field label="Game date">
              <TextInput type="date" value={form.game_date} onChange={e => setForm(f => ({ ...f, game_date: e.target.value }))} required />
            </Field>
            <Field label="Regulation length">
              <Select value={form.regulation_innings} onChange={e => setForm(f => ({ ...f, regulation_innings: Number(e.target.value) }))} data-testid="regulation-innings" title="7 innings for a normal youth game; pick another only when the tournament, league or event rules require it — the scorebook will not accept a regulation final before it is reached">
                {[5, 6, 7, 8, 9].map(n => <option key={n} value={n}>{n} innings{n === 7 ? ' (default)' : ''}</option>)}
              </Select>
            </Field>
            <Field label="Session type">
              <Select value={form.game_type} onChange={e => setForm(f => ({ ...f, game_type: e.target.value }))}>
                <option value="game">Game</option>
                <option value="pro_day">Pro Day / controlled session</option>
              </Select>
            </Field>
            <Field label="Event label">
              <TextInput value={form.event_label} onChange={e => setForm(f => ({ ...f, event_label: e.target.value }))} placeholder="Salt Lake Summer Classic pool play" />
            </Field>
          </div>
        </section>

        <section className="rounded-2xl border p-6" style={cardStyle}>
          <h2 className="text-lg font-bold text-white mb-1" style={{ fontSize: '1.125rem' }}>Order</h2>
          <p className="text-xs mb-4" style={{ color: '#64748b' }}>
            Only implemented modules are orderable. Inactive registry modules unlock as their delivery phase ships.
          </p>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-4 mb-4">
            <Field label="Package">
              <Select value={form.package_key} onChange={e => setForm(f => ({ ...f, package_key: e.target.value }))}>
                {boot.packages.filter(p => p.orderable).map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
              </Select>
            </Field>
            <Field label="Assign analyst">
              <Select value={form.assigned_to} onChange={e => setForm(f => ({ ...f, assigned_to: e.target.value }))}>
                <option value="">— unassigned —</option>
                {boot.analysts.map(a => <option key={a.id} value={a.id}>{a.name} ({roleLabel(a.role)})</option>)}
              </Select>
            </Field>
            <Field label="Due date">
              <TextInput type="date" value={form.due_date} onChange={e => setForm(f => ({ ...f, due_date: e.target.value }))} />
            </Field>
          </div>
          {boot.packages.some(p => !p.orderable) && (
            <p className="text-[11px] mb-4" style={{ color: '#475569' }} data-testid="packages-unavailable">
              Not orderable yet: {boot.packages.filter(p => !p.orderable).map(p => `${p.label} (${p.unavailable_reason})`).join(' · ')}.
            </p>
          )}
          <p className="text-[11px] font-bold uppercase tracking-widest mb-2" style={{ color: '#94a3b8' }}>Activated metric requirements</p>
          <div className="flex flex-wrap gap-2">
            {requirementPreview.map(r => (
              <span key={r.metric_code} className="flex items-center gap-2 text-xs font-bold px-2.5 py-1.5 rounded-lg border" style={{ borderColor: '#1e3a5f', color: '#cfe8ff' }}>
                {r.label} <MethodChip method={r.method} />
              </span>
            ))}
          </div>
        </section>

        <section className="rounded-2xl border p-6" style={cardStyle}>
          <h2 className="text-lg font-bold text-white mb-4" style={{ fontSize: '1.125rem' }}>Consent & notes</h2>
          <div className="flex flex-col gap-3">
            <label className="flex items-center gap-2 text-sm cursor-pointer" style={{ color: '#cfe8ff' }}>
              <input
                type="checkbox"
                checked={form.media_consent}
                onChange={e => setForm(f => ({ ...f, media_consent: e.target.checked }))}
                className="accent-sky-400"
              />
              Order includes media consent (recorded and auditable; legal language pending)
            </label>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
              <Field label="Customer contact email (notifications)">
                <TextInput type="email" value={form.contact_email} onChange={e => setForm(f => ({ ...f, contact_email: e.target.value }))} placeholder="coach@example.com" />
              </Field>
              <Field label="Sharing scope">
                <Select value={form.sharing_scope} onChange={e => setForm(f => ({ ...f, sharing_scope: e.target.value }))}>
                  {(boot.sharing_scopes || ['internal', 'customer']).map(sc => (
                    <option key={sc} value={sc}>{SHARING_LABELS[sc] || sc}</option>
                  ))}
                </Select>
              </Field>
              <Field label="Notes">
                <TextInput value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} placeholder="Radar CSV expected from tournament ops" />
              </Field>
            </div>
            <label className="flex items-start gap-2 text-sm cursor-pointer mt-1" style={{ color: '#fbbf24' }}>
              <input
                type="checkbox"
                checked={form.synthetic}
                onChange={e => setForm(f => ({ ...f, synthetic: e.target.checked }))}
                className="mt-0.5 accent-amber-400"
                data-testid="synthetic-toggle"
              />
              <span>
                Synthetic / test job
                <span className="block text-xs" style={{ color: '#94a3b8' }}>
                  Labelled everywhere it appears. Customer notifications, player-profile publication, and pipeline analytics are suppressed — the workflow itself runs normally.
                </span>
              </span>
            </label>
          </div>
        </section>

        <div>
          <PrimaryButton type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create job'}</PrimaryButton>
        </div>
      </form>
    </div>
  );
}

export function JobDetailPage() {
  const { jobId } = useParams();
  const { user } = useAuth();
  const [job, setJob] = useState(null);
  const [boot, setBoot] = useState(null);
  const [feeds, setFeeds] = useState([]);
  const [uploadPct, setUploadPct] = useState(null);
  const [uploadLabel, setUploadLabel] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api.commandJob(jobId).then(d => setJob(d.job)).catch(err => setError(err.message));
    api.commandBootstrap().then(setBoot).catch(() => {});
    api.commandJobFeeds(jobId).then(d => setFeeds(d.feeds)).catch(() => {});
  }, [jobId]);

  // Poll while any feed is mid-pipeline so statuses land without refreshes.
  useEffect(() => {
    const busy = feeds.some(f => ['uploading', 'uploaded', 'queued', 'processing', 'retrying'].includes(f.status));
    if (!busy) return;
    const t = setInterval(() => {
      api.commandJobFeeds(jobId).then(d => setFeeds(d.feeds)).catch(() => {});
    }, 2500);
    return () => clearInterval(t);
  }, [feeds, jobId]);

  async function handleUpload(file) {
    if (!file) return;
    setError('');
    setNotice('');
    // Policy check before a byte moves — a blocked file never starts.
    const verdict = validateUpload({ name: file.name, size: file.size, type: file.type });
    if (!verdict.ok) return setError(verdict.error);
    if (verdict.warning) setNotice(verdict.warning);
    setUploadPct(0);
    setUploadLabel('starting…');
    try {
      const result = await uploadFeed(jobId, file, {
        label: 'Behind Home',
        onProgress: p => {
          setUploadPct(p.pct);
          setUploadLabel(`part ${p.part}/${p.totalParts}${p.resumed ? ' (resumed)' : ''} — ${Math.round(p.pct * 100)}%`);
        },
      });
      if (result.duplicate) setNotice('This exact file is already attached to the job — nothing was re-uploaded.');
      else if (result.resumed) setNotice('Resumed the interrupted upload — only the missing parts were sent.');
      const d = await api.commandJobFeeds(jobId);
      setFeeds(d.feeds);
    } catch (err) {
      // Stage-labelled failure from mediaUpload — show it verbatim, plus the
      // one action that matters when the transfer is resumable.
      setError(`${err.message}${err.hint ? ` ${err.hint}` : ''}${err.resumable ? ' Nothing is lost — choose the same file again and the upload resumes where it stopped.' : ''}`);
    } finally {
      setUploadPct(null);
      setUploadLabel('');
    }
  }

  async function retryFeed(f) {
    setError('');
    setNotice('');
    try {
      const { stage } = await api.commandRetryFeed(f.id);
      setNotice(`Retrying processing for ${f.original_name} — restarting at the ${stage === 'proxy' ? 'review-proxy encode' : 'media inspection'} step against the original already in storage. Nothing needs re-uploading.`);
    } catch (err) {
      setError(`Could not retry processing: ${err.message}`);
    }
    const d = await api.commandJobFeeds(jobId).catch(() => null);
    if (d) setFeeds(d.feeds);
  }

  async function transition(kind, to) {
    setError('');
    try {
      const { job: updated } = await api.commandJobStatus(jobId, kind, to);
      setJob(updated);
    } catch (err) {
      setError(err.message);
    }
  }

  async function addRequirement(code) {
    setError('');
    try {
      const { job: updated } = await api.commandAddRequirement(jobId, code);
      setJob(updated);
    } catch (err) {
      setError(err.message);
    }
  }

  async function toggleRequirement(r) {
    try {
      await api.commandToggleRequirement(r.id, !r.enabled);
      const { job: updated } = await api.commandJob(jobId);
      setJob(updated);
    } catch (err) {
      setError(err.message);
    }
  }

  if (error && !job) return <p style={{ color: '#f87171' }}>{error}</p>;
  if (!job) return <p style={{ color: '#94a3b8' }}>Loading job…</p>;

  const hasValidatedSource = (job.game_record_sources || []).some(g => g.validation_status === 'validated');
  const nextRecord = {
    pending: ['in_progress'], in_progress: ['validated'], validated: ['released', 'in_progress'], released: ['in_progress'],
  }[job.game_record_status] || [];
  const nextMetric = {
    not_started: ['in_progress'], in_progress: ['ready_for_review'],
    ready_for_review: ['approved', 'needs_correction'], needs_correction: ['in_progress'],
    approved: ['released'], released: ['needs_correction'],
  }[job.metric_release_status] || [];

  return (
    <div>
      <Link to="/command" className="text-xs hover:underline" style={{ color: '#64748b' }}>← Production queue</Link>
      <div className="flex items-start justify-between gap-4 mt-1 mb-6 flex-wrap">
        <div>
          {!!job.synthetic && (
            <p className="inline-block text-[10px] font-bold uppercase tracking-widest px-2 py-1 rounded mb-1.5"
              style={{ backgroundColor: 'rgba(251, 191, 36, 0.15)', color: '#fbbf24' }}>
              Synthetic — pipeline test · notifications suppressed
            </p>
          )}
          <h1 className="text-2xl font-bold text-white">
            {job.team_name}{job.opponent_label ? ` vs ${job.opponent_label}` : ''}
          </h1>
          <p className="text-sm" style={{ color: '#94a3b8' }}>
            {job.game_date} · {job.order_label}{job.tournament_name ? ` · ${job.tournament_name}` : ''}{job.game_type === 'pro_day' ? ' · Pro Day session' : ` · ${job.regulation_innings || 7}-inning game`}
            {job.media_consent ? '' : ' · no media consent'}
          </p>
        </div>
        <div className="flex gap-2 items-center flex-wrap">
          <StatusBadge value={job.metric_release_status} />
          <span className="text-xs" style={{ color: '#475569' }}>metrics</span>
          <StatusBadge value={job.game_record_status} />
          <span className="text-xs" style={{ color: '#475569' }}>game record</span>
        </div>
      </div>

      <ErrorNote>{error}</ErrorNote>

      <div className="grid lg:grid-cols-2 gap-6 items-start">
        <div className="flex flex-col gap-6">
        <section className="rounded-2xl border p-6" style={cardStyle}>
          <h2 className="text-lg font-bold text-white mb-1" style={{ fontSize: '1.125rem' }}>Video feeds</h2>
          <p className="text-xs mb-3" style={{ color: '#64748b' }}>
            Originals stream to storage in resumable 50 MB parts; the worker inspects, flags VFR, and builds the constant-frame-rate review proxy.
          </p>
          {feeds.length === 0 && <p className="text-sm mb-3" style={{ color: '#94a3b8' }}>No feeds attached yet.</p>}
          {feeds.map(f => <FeedRow key={f.id} feed={f} onRetry={retryFeed} />)}
          <div className="mt-3">
            {uploadPct == null ? (
              <label className="inline-block px-4 py-2 rounded-lg text-sm font-bold cursor-pointer" style={{ backgroundColor: '#38bdf8', color: '#06122b' }}>
                + Attach video feed
                <input type="file" accept="video/*,.mp4,.mov,.mts,.m2ts" className="hidden" onChange={e => handleUpload(e.target.files?.[0])} />
              </label>
            ) : (
              <div>
                <div className="w-full rounded-full h-2 overflow-hidden" style={{ backgroundColor: 'rgba(30, 41, 59, 0.9)' }}>
                  <div className="h-2 rounded-full transition-all" style={{ width: `${Math.round(uploadPct * 100)}%`, backgroundColor: '#38bdf8' }} />
                </div>
                <p className="text-xs mt-1.5 tabular-nums" style={{ color: '#94a3b8' }}>Uploading {uploadLabel}</p>
              </div>
            )}
            {notice && <p className="text-xs mt-2" style={{ color: '#fbbf24' }}>{notice}</p>}
          </div>
        </section>

        <section className="rounded-2xl border p-6" style={cardStyle}>
          <h2 className="text-lg font-bold text-white mb-1" style={{ fontSize: '1.125rem' }}>Metric requirements</h2>
          <p className="text-xs mb-4" style={{ color: '#64748b' }}>The job checklist is generated from these. M2 adds feeds + capture readiness against them.</p>
          {job.requirements.map(r => (
            <div key={r.id} className="flex items-center justify-between py-2.5 border-t gap-3" style={{ borderColor: '#1e3a5f' }}>
              <div className="min-w-0">
                <p className="text-sm font-bold" style={{ color: r.enabled ? '#f8fafc' : '#475569' }}>
                  {r.label} <span className="ml-1 text-[10px] font-bold uppercase" style={{ color: '#64748b' }}>tier {r.availability_tier} · {r.recipe_version}</span>
                </p>
                <p className="text-xs truncate" style={{ color: '#64748b' }}>{r.capture_requirements}</p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <MethodChip method={r.method} />
                <GhostButton
                  onClick={() => toggleRequirement(r)}
                  disabled={!!r.enabled && job.requirements.filter(x => x.enabled).length === 1}
                  title={r.enabled && job.requirements.filter(x => x.enabled).length === 1 ? 'A job must keep at least one active metric' : undefined}
                >
                  {r.enabled ? 'Disable' : 'Enable'}
                </GhostButton>
              </div>
            </div>
          ))}
          {(job.addable_metrics || []).length > 0 && (
            <div className="pt-3 border-t flex flex-wrap items-center gap-2" style={{ borderColor: '#1e3a5f' }} data-testid="addable-metrics">
              <span className="text-[11px] font-bold uppercase tracking-widest" style={{ color: '#64748b' }} title="The package includes these now; this job was made before it did">New in {job.order_label}</span>
              {job.addable_metrics.map(m => (
                <GhostButton key={m.metric_code} onClick={() => addRequirement(m.metric_code)} title={m.capture_requirements} data-testid={`add-metric-${m.metric_code}`}>+ {m.label}</GhostButton>
              ))}
            </div>
          )}
        </section>
        </div>

        <div className="flex flex-col gap-6">
          <section className="rounded-2xl border p-6" style={cardStyle}>
            <h2 className="text-lg font-bold text-white mb-1" style={{ fontSize: '1.125rem' }}>Status</h2>
            <p className="text-xs mb-3" style={{ color: '#64748b' }}>
              Approve/release requires Reviewer or Admin. Signed in as <b style={{ color: '#38bdf8' }}>{roleLabel(user?.role)}</b>.
            </p>
            <div className="flex flex-wrap gap-2">
              <Link
                to={`/command/jobs/${job.id}/radar`}
                className="px-4 py-2 rounded-xl text-sm font-bold"
                style={{ backgroundColor: 'rgba(74, 222, 128, 0.12)', color: '#4ade80' }}
              >
                Radar queue →
              </Link>
              <Link
                to={`/command/jobs/${job.id}/running`}
                className="px-4 py-2 rounded-xl text-sm font-bold"
                style={{ backgroundColor: 'rgba(56, 189, 248, 0.12)', color: '#38bdf8' }}
              >
                Running queue →
              </Link>
              <Link
                to={`/command/jobs/${job.id}/scorebook`}
                className="px-4 py-2 rounded-xl text-sm font-bold"
                style={{ backgroundColor: 'rgba(167, 139, 250, 0.14)', color: '#c4b5fd' }}
              >
                Scorebook →
              </Link>
              <Link
                to={`/command/jobs/${job.id}/review`}
                className="px-4 py-2 rounded-xl text-sm font-bold"
                style={{ backgroundColor: 'rgba(251, 191, 36, 0.12)', color: '#fbbf24' }}
              >
                Review &amp; publish →
              </Link>
              {nextMetric.map(to => (
                <PrimaryButton key={to} onClick={() => transition('metric_release', to)}>
                  Metrics → {to.replace(/_/g, ' ')}
                </PrimaryButton>
              ))}
              {nextRecord.map(to => (
                <GhostButton
                  key={`gr-${to}`}
                  onClick={() => transition('game_record', to)}
                  disabled={to === 'validated' && !hasValidatedSource}
                  title={to === 'validated' && !hasValidatedSource ? 'Validate a game-record source below first' : to === 'released' ? 'Publishes box-score statistics to player profiles' : undefined}
                  style={to === 'released' ? { borderColor: '#4ade80', color: '#4ade80' } : undefined}
                >
                  Game record → {to.replace(/_/g, ' ')}
                </GhostButton>
              ))}
              {job.game_record_status === 'pending' && (
                <GhostButton onClick={() => transition('game_record', 'not_ordered')} title="Only when this order does not include a box score. The scorebook still works; nothing from it publishes until the track is reopened.">Mark game record as not ordered</GhostButton>
              )}
              {job.game_record_status === 'not_ordered' && (
                <GhostButton onClick={() => transition('game_record', 'pending')} title="Put the game-record track back to pending so a validated scorebook or import can release">Reopen game-record track</GhostButton>
              )}
            </div>
          </section>

          <TournamentLinkPanel job={job} onChanged={async () => { try { const { job: updated } = await api.commandJob(job.id); setJob(updated); } catch (err) { setError(err.message); } }} />

          <PairingPanel job={job} />

          <section className="rounded-2xl border p-6" style={cardStyle}>
            <h2 className="text-lg font-bold text-white mb-3" style={{ fontSize: '1.125rem' }}>Assignment</h2>
            <div className="grid grid-cols-2 gap-4">
              <Field label="Analyst">
                <Select
                  value={job.assigned_to || ''}
                  onChange={async e => {
                    try {
                      const { job: updated } = await api.commandUpdateJob(job.id, { assigned_to: e.target.value ? Number(e.target.value) : null });
                      setJob(updated);
                    } catch (err) { setError(err.message); }
                  }}
                >
                  <option value="">— unassigned —</option>
                  {(boot?.analysts || []).map(a => <option key={a.id} value={a.id}>{a.name} ({roleLabel(a.role)})</option>)}
                </Select>
              </Field>
              <Field label="Regulation length">
                <Select
                  value={job.regulation_innings || 7}
                  onChange={async e => {
                    try {
                      const { job: updated } = await api.commandUpdateJob(job.id, { regulation_innings: Number(e.target.value) });
                      setJob(updated);
                    } catch (err) { setError(err.message); }
                  }}
                  title="Scheduled innings for this game; the scorebook only accepts a regulation final once it is reached"
                  data-testid="job-regulation"
                >
                  {[5, 6, 7, 8, 9].map(n => <option key={n} value={n}>{n} innings{n === 7 ? ' (default)' : ''}</option>)}
                </Select>
              </Field>
              <Field label="Blocker reason">
                <TextInput
                  value={job.blocker_reason || ''}
                  onChange={e => setJob(jb => ({ ...jb, blocker_reason: e.target.value }))}
                  onBlur={async e => {
                    try {
                      const { job: updated } = await api.commandUpdateJob(job.id, { blocker_reason: e.target.value });
                      setJob(updated);
                    } catch (err) { setError(err.message); }
                  }}
                  placeholder="waiting on footage"
                />
              </Field>
            </div>
          </section>

          <GameRecordSources job={job} onChange={setJob} setError={setError} />

          <section className="rounded-2xl border p-6" style={cardStyle}>
            <h2 className="text-lg font-bold text-white mb-1" style={{ fontSize: '1.125rem' }}>Customer notifications</h2>
            <p className="text-xs mb-3" style={{ color: '#64748b' }}>
              Auditable events{job.contact_email ? ` · contact: ${job.contact_email}` : ' · no contact email on order'} · email sends automatically once the provider is configured.
            </p>
            {(job.notifications || []).length === 0 ? (
              <p className="text-sm" style={{ color: '#94a3b8' }}>No events yet.</p>
            ) : (job.notifications || []).map(n => (
              <p key={n.id} className="text-xs py-1.5 border-t" style={{ borderColor: '#1e3a5f', color: '#cfe8ff' }}>
                <b>{n.event_key.replace(/_/g, ' ')}</b> · {n.audience} ·{' '}
                <span style={{ color: n.email_status === 'sent' ? '#4ade80' : n.email_status === 'failed' ? '#f87171' : '#64748b' }}>email {n.email_status}</span>
                <span style={{ color: '#475569' }}> · {n.created_at}</span>
              </p>
            ))}
          </section>

          <section className="rounded-2xl border p-6" style={cardStyle}>
            <h2 className="text-lg font-bold text-white mb-3" style={{ fontSize: '1.125rem' }}>Audit trail</h2>
            {job.audit.length === 0 ? (
              <p className="text-sm" style={{ color: '#94a3b8' }}>No actions yet.</p>
            ) : job.audit.map(a => (
              <p key={a.id} className="text-xs py-1.5 border-t" style={{ borderColor: '#1e3a5f', color: '#94a3b8' }}>
                <b style={{ color: '#cfe8ff' }}>{a.actor_name || 'system'}</b> · {a.action.replace(/_/g, ' ')}
                {a.scope && a.scope !== 'job' ? <span style={{ color: '#64748b' }}> · {a.scope}{a.subject ? ` ${String(a.subject).replace(/_/g, ' ')}` : ''}</span> : null}
                {a.prev_state || a.new_state ? <span> · {a.prev_state || '—'} → <b style={{ color: '#f8fafc' }}>{a.new_state || '—'}</b></span> : null}
                {a.note ? <span> · {a.note}</span> : null}
                <span style={{ color: '#475569' }}> · {a.created_at}</span>
              </p>
            ))}
          </section>
        </div>
      </div>
    </div>
  );
}
