// One game in a facility workspace: details, both lineups, footage (terms
// then resumable uploads), and review & submit. It saves as you go; two
// people on one game get a clear "someone else changed it" instead of
// overwriting each other. After submitting, the same page tracks it.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { CircleCheck, Circle, TriangleAlert, ExternalLink } from 'lucide-react';
import { api } from '../../lib/api';
import { useIntakeConfig, fmtDate, fmtDateTime, timeAgo } from '../../lib/intake';
import { Field, TextInput, Select, PrimaryButton, GhostButton, ErrorNote } from '../../components/admin/ui';
import { InfoTip } from '../../components/Tooltip';
import { Card, PageTitle, StatusPill, Banner, SectionTitle, TextArea, Issues } from '../intake/ui';
import { TermsStep } from '../intake/WizardSteps';
import { SaveState } from '../intake/SubmitPages';
import { Progress, Results } from '../intake/SubmissionPages';
import UploadPanel from '../intake/UploadPanel';
import LineupSide from './LineupEditor';
import { muted, faint, line, when, where, fullName, teamLabel, isActive, useWorkspace } from './format';

const DETAIL_KEYS = ['event_id', 'game_date', 'start_time', 'division', 'field', 'game_number', 'location', 'home_team_id', 'home_label', 'away_team_id', 'away_label',
  'home_score', 'away_score', 'coverage', 'gamechanger_url', 'gamechanger_note', 'notes'];
const SIDES = ['home', 'away'];

function formFrom(view) {
  return {
    details: Object.fromEntries(DETAIL_KEYS.map(k => [k, view.game[k] ?? ''])),
    lineups: Object.fromEntries(view.sides.map(s => [s.side, {
      players: s.players.map(p => ({ ...p, position: p.position || '', jersey: p.jersey || '' })),
      pitchers: s.pitchers.map(p => ({ key: p.key, entered_inning: p.entered_inning ?? '' })),
    }])),
  };
}

// The PUT body: players in order; pitchers named by their place in that list.
function bodyFrom(form) {
  return {
    details: form.details,
    lineups: Object.fromEntries(SIDES.map(side => {
      const l = form.lineups[side] || { players: [], pitchers: [] };
      const players = [...l.players.filter(p => p.batting), ...l.players.filter(p => !p.batting)];
      return [side, {
        players: players.map(p => (p.roster_id
          ? { roster_id: p.roster_id, jersey: p.jersey, position: p.position, batting: p.batting }
          : { first_name: p.first_name, last_name: p.last_name, jersey: p.jersey, position: p.position, batting: p.batting })),
        pitchers: l.pitchers.map(pt => ({ player: players.findIndex(p => p.key === pt.key), entered_inning: pt.entered_inning === '' ? null : Number(pt.entered_inning) }))
          .filter(pt => pt.player >= 0),
      }];
    })),
  };
}

export default function FacilityGamePage() {
  const { ws, slug, base, reload: reloadWorkspace } = useWorkspace();
  const { gameId } = useParams();
  const navigate = useNavigate();
  const config = useIntakeConfig();
  const [view, setView] = useState(null);
  const [form, setForm] = useState(null);
  const [savedJson, setSavedJson] = useState('');
  const [tab, setTab] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState('');
  const [uploadBusy, setUploadBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [justSent, setJustSent] = useState(false);
  const formRef = useRef(null);
  const baseRef = useRef(null);
  const chain = useRef(Promise.resolve());
  useEffect(() => { formRef.current = form; }, [form]);

  const adopt = useCallback(v => {
    const f = formFrom(v);
    setView(v); setForm(f); formRef.current = f;
    setSavedJson(JSON.stringify(f)); baseRef.current = v.game.updated_at; setConflict('');
    return v;
  }, []);

  useEffect(() => {
    let live = true;
    api.facilityGame(slug, gameId).then(v => {
      if (!live) return;
      adopt(v);
      setTab(v.submission.status.key === 'draft' ? 'game' : 'status');
    }).catch(err => live && setError(err.status === 404 ? 'We couldn’t find that game.' : err.message));
    return () => { live = false; };
  }, [slug, gameId, adopt]);

  // Uploads and status changes: take the server's view, keep the local form.
  const refresh = useCallback(async () => { const v = await api.facilityGame(slug, gameId); setView(v); return v; }, [slug, gameId]);
  const uploadRoutes = useMemo(() => api.facilityUploads(slug, gameId), [slug, gameId]);

  // Saves run one at a time, in order, always with the latest form.
  const persist = useCallback(() => {
    const run = async () => {
      const snapshot = formRef.current;
      if (!snapshot) return null;
      setSaving(true);
      try {
        const v = await api.facilitySaveGame(slug, gameId, { ...bodyFrom(snapshot), base_updated_at: baseRef.current });
        baseRef.current = v.game.updated_at;
        setView(v);
        setSavedJson(JSON.stringify(snapshot));
        setError('');
        return v;
      } catch (err) {
        if (err.code === 'edit_conflict') setConflict(err.message);
        else setError(`Your latest changes aren’t saved yet: ${err.message}`);
        throw err;
      } finally {
        setSaving(false);
      }
    };
    const p = chain.current.then(run, run);
    chain.current = p.catch(() => {});
    return p;
  }, [slug, gameId]);

  const dirty = !!form && JSON.stringify(form) !== savedJson;
  useEffect(() => {
    if (!dirty || conflict || !view?.editable) return undefined;
    const t = setTimeout(() => { persist().catch(() => {}); }, 1200);
    return () => clearTimeout(t);
  }, [form, dirty, conflict, view?.editable, persist]);

  if (error && !view) return <Banner tone="error" title="Something went wrong">{error} <Link to={base} className="font-bold underline">Back to games</Link></Banner>;
  if (!view || !form || !config || !tab) return <p style={muted}>Loading the game…</p>;

  const sub = view.submission;
  const draft = sub.status.key === 'draft';
  const editable = view.editable;
  const rightsOk = sub.rights?.action === 'grant';
  const teamsById = Object.fromEntries(ws.teams.map(t => [t.id, t]));
  const sideName = s => {
    const id = form.details[`${s}_team_id`];
    if (!id) return form.details[`${s}_label`] || '';
    // A submitted game keeps the name it was sent with, even if the team was renamed since.
    const saved = view.sides.find(x => x.side === s);
    return (saved?.team_id === id && saved.name) || teamsById[id]?.name || '';
  };
  const title = sideName('home') || sideName('away') ? `${sideName('home') || 'TBD'} vs ${sideName('away') || 'TBD'}` : 'New game';
  const tabs = [
    { key: 'game', label: 'Game' },
    { key: 'lineups', label: 'Lineups' },
    { key: 'footage', label: 'Footage' },
    draft ? { key: 'review', label: 'Review & submit' } : { key: 'status', label: 'Status' },
  ];
  const index = tabs.findIndex(t => t.key === tab);

  const setDetails = fields => setForm(f => {
    const details = { ...f.details, ...fields };
    const lineups = { ...f.lineups };
    // A side whose team changed keeps only its guests.
    for (const s of SIDES) {
      if (`${s}_team_id` in fields && String(fields[`${s}_team_id`] || '') !== String(f.details[`${s}_team_id`] || '')) {
        const players = (lineups[s]?.players || []).filter(p => !p.roster_id);
        lineups[s] = { players, pitchers: (lineups[s]?.pitchers || []).filter(pt => players.some(p => p.key === pt.key)) };
      }
    }
    return { details, lineups };
  });
  const setLineup = side => value => setForm(f => ({ ...f, lineups: { ...f.lineups, [side]: value } }));

  async function go(next) {
    if (dirty && editable && !conflict) await persist().catch(() => {});
    setTab(next);
    window.scrollTo(0, 0);
  }

  async function submit() {
    setSubmitting(true); setError('');
    try {
      if (dirty) await persist();
      const v = await api.facilitySubmitGame(slug, gameId);
      adopt(v);
      setJustSent(true);
      setTab('status');
      reloadWorkspace().catch(() => {});
      window.scrollTo(0, 0);
    } catch (err) {
      setError(err.message);
      refresh().catch(() => {});
    } finally { setSubmitting(false); }
  }

  async function discard() {
    if (!window.confirm('Discard this game? Anything uploaded to it is deleted.')) return;
    try { await api.facilityDiscardGame(slug, gameId); await reloadWorkspace(); navigate(base); }
    catch (err) { setError(err.message); }
  }

  async function reloadAfterConflict() {
    try { adopt(await api.facilityGame(slug, gameId)); } catch (err) { setError(err.message); }
  }

  // A side gets a full lineup editor when it is one of the facility's teams;
  // the other team's lineup is optional.
  const sides = SIDES.map(s => {
    const teamId = Number(form.details[`${s}_team_id`]) || null;
    const server = view.sides.find(x => x.side === s);
    const sameTeam = server && Number(server.team_id) === teamId;
    return { side: s, name: sideName(s), facility_team: !!teamId, roster: sameTeam ? server.roster : [] };
  });

  return (
    <div className="flex flex-col gap-6" data-testid="facility-game" data-tab={tab}>
      <div>
        <Link to={base} className="text-xs hover:underline" style={faint}>← Games</Link>
        <PageTitle eyebrow={`Game ${sub.public_id}`} title={title}
          actions={<>{editable && <SaveState saving={saving} dirty={dirty} />}<StatusPill status={sub.status} /></>}>
          <span style={faint}>Started by {view.game.created_by_name || 'someone'} {timeAgo(view.game.created_at)}{view.game.updated_by_name ? ` · last edited by ${view.game.updated_by_name} ${timeAgo(view.game.updated_at)}` : ''}</span>
          {sub.test && <span className="ml-2 text-[10px] font-bold uppercase tracking-widest px-1.5 py-0.5 rounded" style={{ backgroundColor: 'rgba(251, 191, 36, 0.15)', color: '#fbbf24' }}>Test</span>}
        </PageTitle>
      </div>

      {justSent && <Banner tone="success" title="Game submitted">Diamond Metrics has it. This page shows where it is, and we’ll ask here if we need anything.</Banner>}
      {conflict && <Banner tone="warn" title="Someone else is editing this game" actions={<GhostButton type="button" onClick={reloadAfterConflict}>Reload their changes</GhostButton>}>{conflict}</Banner>}
      {!draft && !editable && sub.status.key !== 'closed' && view.game && ws.viewer.can_edit && (
        <Banner tone="info">Diamond Metrics has started on this game — send us a message on the Status tab for any change.</Banner>
      )}
      {uploadBusy && tab !== 'footage' && <Banner tone="info">Upload in progress — keep this page open until it finishes.</Banner>}

      <nav aria-label="Sections">
        <ol className="flex gap-1 flex-wrap">
          {tabs.map((t, i) => (
            <li key={t.key}>
              <button type="button" onClick={() => go(t.key)} aria-current={t.key === tab ? 'step' : undefined} data-testid={`tab-${t.key}`}
                className="px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer"
                style={t.key === tab ? { backgroundColor: 'rgba(56, 189, 248, 0.15)', color: '#38bdf8' } : { color: i < index ? '#cbd5e1' : '#64748b' }}>
                {draft && <span className="mr-1.5">{i + 1}</span>}{t.label}
              </button>
            </li>
          ))}
        </ol>
      </nav>

      {tab === 'game' && <GameDetails form={form} setDetails={setDetails} ws={ws} view={view} readOnly={!editable} />}

      {tab === 'lineups' && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
          {sides.map(s => (
            <LineupSide key={`${s.side}-${form.details[`${s.side}_team_id`] || 'x'}`} side={s} value={form.lineups[s.side] || { players: [], pitchers: [] }} onChange={setLineup(s.side)}
              positions={view.positions} readOnly={!editable} optional={!s.facility_team} />
          ))}
        </div>
      )}

      {/* Mounted while uploads run, so they keep going on the other tabs. */}
      {(tab === 'footage' || uploadBusy) && (
        <div className="flex flex-col gap-6" hidden={tab !== 'footage'}>
          {!rightsOk && draft && view.can.accept_terms && (
            <Card className="p-6">
              <TermsStep sub={sub} config={config} role="director"
                loadTerms={() => api.facilityGameTerms(slug, gameId)}
                acceptTerms={body => api.facilityAcceptRights(slug, gameId, body)}
                onAccepted={v => setView(v)} />
            </Card>
          )}
          {!rightsOk && draft && !view.can.accept_terms && <Banner tone="info">The facility’s own users accept the footage terms and upload video.</Banner>}
          {rightsOk && view.can.add_files ? (
            <UploadPanel routes={uploadRoutes} config={config} sub={sub} onRefresh={refresh} onBusyChange={setUploadBusy}
              supportingKinds={['scorecard', 'radar_csv']} duplicateLink={null} />
          ) : rightsOk && <FileList sub={sub} config={config} />}
        </div>
      )}

      {tab === 'review' && draft && <Review view={view} form={form} sideName={sideName} ws={ws} onEdit={go} />}
      {tab === 'status' && !draft && <Status view={view} slug={slug} gameId={gameId} onUpdate={setView} config={config} />}

      <ErrorNote>{error}</ErrorNote>
      {draft && (
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex gap-2">
            {index > 0 && <GhostButton type="button" onClick={() => go(tabs[index - 1].key)}>Back</GhostButton>}
            <GhostButton type="button" onClick={() => go(tab).then(() => navigate(base))}>Save and close</GhostButton>
          </div>
          <div className="flex gap-3 items-center">
            {view.can.discard && <button type="button" onClick={discard} className="text-xs hover:underline cursor-pointer" style={faint}>Discard game</button>}
            {tab === 'review' ? (
              view.can.submit && (
                <PrimaryButton type="button" onClick={submit} disabled={sub.readiness.length > 0 || uploadBusy || submitting || !!conflict} data-testid="submit-game">
                  {submitting ? 'Sending…' : 'Submit game'}
                </PrimaryButton>
              )
            ) : <PrimaryButton type="button" onClick={() => go(tabs[index + 1].key)} data-testid="next">Next: {tabs[index + 1].label}</PrimaryButton>}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Game details ─────────────────────────────────────────────────────────
function TeamPicker({ side, form, setDetails, ws, view, readOnly }) {
  const d = form.details;
  const teamId = d[`${side}_team_id`];
  const other = !teamId && (d[`${side}_label`] !== '' || form.details[`_${side}_other`]);
  const value = teamId ? String(teamId) : other ? 'other' : '';
  const label = side === 'home' ? 'Home team' : 'Away team';
  // Active teams, plus the one this game already names (it may be archived or renamed since).
  const saved = view.sides.find(x => x.side === side && x.team_id);
  const options = ws.teams.filter(t => isActive(t) || t.id === saved?.team_id)
    .map(t => ({ id: t.id, label: t.id === saved?.team_id && t.name !== saved.name ? saved.name : teamLabel(t) }));
  if (saved && !options.some(o => o.id === saved.team_id)) options.unshift({ id: saved.team_id, label: saved.name });
  return (
    <div className="flex flex-col gap-2">
      <Field label={label}>
        <Select value={value} disabled={readOnly} data-testid={`${side}-team`} onChange={e => {
          const v = e.target.value;
          const team = ws.teams.find(t => String(t.id) === v);
          if (v === 'other') setDetails({ [`${side}_team_id`]: '', [`_${side}_other`]: true });
          else setDetails({ [`${side}_team_id`]: v ? Number(v) : '', [`${side}_label`]: '', [`_${side}_other`]: false, ...(team && !d.division ? { division: team.age_group || '' } : {}) });
        }}>
          <option value="">Choose…</option>
          {options.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
          <option value="other">Another team…</option>
        </Select>
      </Field>
      {value === 'other' && <TextInput value={d[`${side}_label`]} onChange={e => setDetails({ [`${side}_label`]: e.target.value })} placeholder="Team name" maxLength={100} disabled={readOnly} aria-label={`${label} name`} data-testid={`${side}-label`} />}
    </div>
  );
}

function GameDetails({ form, setDetails, ws, view, readOnly }) {
  const d = form.details;
  const set = k => e => setDetails({ [k]: e.target.value });
  const events = ws.events.filter(e => e.status === 'active' || String(e.id) === String(d.event_id));
  const ro = { disabled: readOnly };
  return (
    <div className="flex flex-col gap-6">
      <Card className="p-6">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="md:col-span-3">
            <Field label="Event" hint={<>Tournaments and showcases are on the <Link to={`/facility/${ws.facility.slug}/events`} className="underline">Events</Link> page.</>}>
              <Select value={d.event_id} onChange={e => setDetails({ event_id: e.target.value ? Number(e.target.value) : '' })} {...ro} data-testid="event">
                <option value="">Choose the event…</option>
                {events.map(e => <option key={e.id} value={e.id}>{e.name}{e.start_date ? ` · ${fmtDate(e.start_date)}` : ''}</option>)}
              </Select>
            </Field>
          </div>
          <Field label="Date"><TextInput type="date" value={d.game_date} onChange={set('game_date')} {...ro} data-testid="game-date" /></Field>
          <Field label="Start time"><TextInput type="time" value={d.start_time} onChange={set('start_time')} {...ro} /></Field>
          <Field label="Division"><TextInput value={d.division} onChange={set('division')} placeholder="12U" maxLength={30} {...ro} /></Field>
          <TeamPicker side="home" form={form} setDetails={setDetails} ws={ws} view={view} readOnly={readOnly} />
          <TeamPicker side="away" form={form} setDetails={setDetails} ws={ws} view={view} readOnly={readOnly} />
          <div className="grid grid-cols-2 gap-3">
            <Field label="Field"><TextInput value={d.field} onChange={set('field')} placeholder="Field 2" maxLength={40} {...ro} /></Field>
            <Field label="Game #"><TextInput value={d.game_number} onChange={set('game_number')} maxLength={20} {...ro} /></Field>
          </div>
          <Field label="Location"><TextInput value={d.location} onChange={set('location')} placeholder="Optional" maxLength={120} {...ro} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Home score"><TextInput value={d.home_score} onChange={set('home_score')} inputMode="numeric" maxLength={2} placeholder="—" {...ro} /></Field>
            <Field label="Away score"><TextInput value={d.away_score} onChange={set('away_score')} inputMode="numeric" maxLength={2} placeholder="—" {...ro} /></Field>
          </div>
          <Field label="Video covers" hint="A whole game, or only some innings or clips.">
            <Select value={d.coverage} onChange={set('coverage')} {...ro}><option value="full">The full game</option><option value="clips">Part of the game</option></Select>
          </Field>
        </div>
      </Card>

      <Card className="p-6">
        <SectionTitle hint="We keep the link as a reference for checking the game record — nothing is imported from GameChanger.">GameChanger</SectionTitle>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Field label="Game link">
            <TextInput value={d.gamechanger_url} onChange={set('gamechanger_url')} placeholder="https://web.gc.com/…" maxLength={500} {...ro} data-testid="gamechanger-url" />
          </Field>
          <Field label="Note"><TextInput value={d.gamechanger_note} onChange={set('gamechanger_note')} placeholder="e.g. scorekeeper missed the 3rd inning" maxLength={500} {...ro} /></Field>
        </div>
        {view.game.gamechanger_url && <a href={view.game.gamechanger_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-bold mt-3 hover:underline" style={{ color: '#38bdf8' }}>Open link <ExternalLink size={12} aria-hidden="true" /></a>}
      </Card>

      <Card className="p-6">
        <Field label="Anything we should know?"><TextArea value={d.notes} onChange={set('notes')} maxLength={2000} rows={3} placeholder="Optional" {...ro} /></Field>
      </Card>
    </div>
  );
}

// ── Review & submit ──────────────────────────────────────────────────────
const STEP_OF = { event: 'game', game_date: 'game', home_team: 'game', away_team: 'game', home_players: 'lineups', away_players: 'lineups', rights: 'footage', video: 'footage', uploads: 'footage', file_action: 'footage' };

function Review({ view, form, sideName, ws, onEdit }) {
  const sub = view.submission;
  const d = form.details;
  const event = ws.events.find(e => String(e.id) === String(d.event_id));
  const ready = sub.readiness.length === 0;
  return (
    <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] gap-6 items-start">
      <Card className="p-6" data-testid="game-review">
        <SectionTitle>Summary</SectionTitle>
        <dl className="text-sm grid grid-cols-[8rem_minmax(0,1fr)] gap-y-2 gap-x-4">
          <dt style={faint}>Event</dt><dd className="text-white">{event?.name || '—'}</dd>
          <dt style={faint}>When</dt><dd className="text-white">{when(d) || '—'}</dd>
          <dt style={faint}>Where</dt><dd className="text-white">{[where(d), d.location].filter(Boolean).join(' · ') || '—'}</dd>
          {SIDES.map(s => {
            const l = form.lineups[s] || { players: [], pitchers: [] };
            const batting = l.players.filter(p => p.batting).length;
            const starter = l.players.find(p => p.key === l.pitchers[0]?.key);
            return [
              <dt key={`${s}t`} style={faint}>{s === 'home' ? 'Home' : 'Away'}</dt>,
              <dd key={`${s}d`} className="text-white">
                {sideName(s) || '—'}{d[`${s}_score`] !== '' && d[`${s}_score`] != null ? ` · ${d[`${s}_score`]}` : ''}
                {l.players.length > 0 && <span className="block text-xs" style={muted}>{batting} batting{l.players.length > batting ? ` · ${l.players.length - batting} didn’t bat` : ''}{starter ? ` · ${fullName(starter)} started` : ''}{l.pitchers.length > 1 ? ` · ${l.pitchers.length - 1} relief` : ''}</span>}
              </dd>,
            ];
          })}
          <dt style={faint}>Video</dt><dd className="text-white">{sub.files.filter(f => f.kind === 'video').length || 'None yet'}</dd>
          <dt style={faint}>GameChanger</dt><dd className="text-white truncate">{d.gamechanger_url || '—'}</dd>
        </dl>
      </Card>
      <div className="flex flex-col gap-4">
        <Card className="p-5" style={ready ? { borderColor: 'rgba(74, 222, 128, 0.45)' } : undefined}>
          <SectionTitle>{ready ? 'Ready to submit' : 'Before you submit'}</SectionTitle>
          {ready ? <p className="text-sm flex items-center gap-2" style={{ color: '#4ade80' }}><CircleCheck size={16} aria-hidden="true" />Everything we need is here.</p> : (
            <ul className="flex flex-col gap-2" data-testid="readiness">
              {sub.readiness.map(m => (
                <li key={m.code} className="text-sm flex items-start gap-2" style={{ color: '#e2e8f0' }}>
                  <Circle size={14} className="mt-0.5 shrink-0" style={{ color: '#fbbf24' }} aria-hidden="true" />
                  <span>{m.text} {STEP_OF[m.code] && <button type="button" className="text-xs font-bold hover:underline cursor-pointer" style={{ color: '#38bdf8' }} onClick={() => onEdit(STEP_OF[m.code])}>Fix</button>}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        {view.warnings.length > 0 && (
          <Card className="p-5">
            <SectionTitle hint="Optional, but each helps us label the game faster.">Good to add</SectionTitle>
            <ul className="flex flex-col gap-1.5">
              {view.warnings.map(w => <li key={w.code} className="text-sm flex items-start gap-2" style={muted}><TriangleAlert size={14} className="mt-0.5 shrink-0" style={{ color: '#94a3b8' }} aria-hidden="true" />{w.text}</li>)}
            </ul>
          </Card>
        )}
      </div>
    </div>
  );
}

// ── After submitting ─────────────────────────────────────────────────────
function Status({ view, slug, gameId, onUpdate, config }) {
  const sub = view.submission;
  const action = sub.status.key === 'action_required';
  const timeline = [...sub.timeline].reverse();
  return (
    <div className="flex flex-col gap-6" data-testid="game-status">
      <Progress sub={sub} />
      {action && (
        <Card className="p-5" style={{ borderColor: 'rgba(251, 191, 36, 0.5)' }}>
          <SectionTitle>We need something from you</SectionTitle>
          <p className="text-sm mb-4 whitespace-pre-line" style={{ color: '#e2e8f0' }}>{sub.message || sub.status.detail}</p>
          {view.can.reply && <Reply slug={slug} gameId={gameId} onSent={onUpdate} prompt="Reply to our team…" />}
        </Card>
      )}
      <Results results={sub.results} />
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)] gap-6 items-start">
        <Card className="p-5">
          <SectionTitle>Updates</SectionTitle>
          <ol className="flex flex-col" data-testid="timeline">
            {timeline.map(e => (
              <li key={e.id} className="py-2.5 border-t first:border-t-0" style={line}>
                <p className="text-xs" style={faint}><b style={{ color: e.from === 'You' ? '#cfe8ff' : '#38bdf8' }}>{e.from === 'You' ? 'Your facility' : e.from}</b> · {fmtDateTime(e.at)}</p>
                <p className="text-sm mt-0.5 whitespace-pre-line" style={{ color: '#e2e8f0' }}>{e.message}</p>
              </li>
            ))}
          </ol>
          {view.can.reply && !action && <MessageUs slug={slug} gameId={gameId} onSent={onUpdate} />}
        </Card>
        <div className="flex flex-col gap-6">
          <FileList sub={sub} config={config} />
          {sub.rights && (
            <Card className="p-5">
              <p className="text-xs" style={faint}>Footage terms</p>
              <p className="text-sm flex items-center gap-1.5" style={{ color: '#e2e8f0' }}>
                Accepted {fmtDate(sub.rights.accepted_at)}
                <InfoTip label="About the footage terms">{`Version ${sub.rights.version}. Kept ${sub.rights.retention_days} days after upload.`}</InfoTip>
              </p>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

function FileList({ sub, config }) {
  const views = Object.fromEntries(config.camera_views.map(v => [v.key, v.label]));
  const kinds = Object.fromEntries(config.file_kinds.map(k => [k.key, k.label]));
  if (!sub.files.length) return null;
  return (
    <Card className="p-5">
      <SectionTitle>Files</SectionTitle>
      <Issues issues={sub.capture_notes} className="mb-1" />
      {sub.files.map(f => (
        <div key={f.id} className="py-2.5 border-t first:border-t-0" style={line} data-testid={`file-${f.id}`}>
          <div className="flex justify-between gap-3">
            <p className="text-sm font-bold text-white min-w-0 truncate">{f.kind === 'video' ? (f.label || views[f.camera_view]) : kinds[f.kind]}</p>
            <span className="text-xs font-bold shrink-0" style={{ color: f.status === 'ready' ? '#4ade80' : f.status === 'needs_customer_action' ? '#f87171' : '#38bdf8' }}>{f.status_label}</span>
          </div>
          <p className="text-xs truncate" style={faint}>{f.original_name}{f.summary ? ` · ${f.summary}` : ''}</p>
          <Issues issues={f.issues} />
        </div>
      ))}
    </Card>
  );
}

function Reply({ slug, gameId, onSent, prompt }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function send() {
    setBusy(true); setError('');
    try { const v = await api.facilityReply(slug, gameId, text); setText(''); onSent(v); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  return (
    <div className="flex flex-col gap-2">
      <TextArea value={text} onChange={e => setText(e.target.value)} placeholder={prompt} maxLength={2000} data-testid="reply" />
      <ErrorNote>{error}</ErrorNote>
      <div><PrimaryButton type="button" onClick={send} disabled={busy || !text.trim()}>{busy ? 'Sending…' : 'Send'}</PrimaryButton></div>
    </div>
  );
}

function MessageUs(props) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-4 pt-4 border-t" style={line}>
      {open
        ? <Reply {...props} onSent={x => { setOpen(false); props.onSent(x); }} prompt="A correction or a question about this game…" />
        : <button type="button" onClick={() => setOpen(true)} className="text-sm font-bold hover:underline cursor-pointer" style={{ color: '#38bdf8' }}>Send us a message</button>}
    </div>
  );
}
