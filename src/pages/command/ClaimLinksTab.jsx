// Command → a facility → Claim links: who can be sent the link to their
// player's profile, who has been, and who has used it. A person presses send;
// nothing goes out on its own. docs/COMMAND_OPS.md §3.26.
import { useEffect, useState } from 'react';
import { Pencil, Send } from 'lucide-react';
import { api } from '../../lib/api';
import { fmtDate, fmtDateTime } from '../../lib/intake';
import { TextInput, Select, PrimaryButton, ErrorNote } from '../../components/admin/ui';
import { Tooltip } from '../../components/Tooltip';
import { Panel } from './intakeShared';
import { Chip, FilterChips, TextButton } from '../facility/shared';
import { muted, faint, line, fullName, teamLabel } from '../facility/format';

const TONE = {
  ready: ['#38bdf8', 'rgba(56, 189, 248, 0.12)'], sent: ['#cfe8ff'], claimed: ['#4ade80', 'rgba(74, 222, 128, 0.12)'],
  failed: ['#f87171', 'rgba(248, 113, 113, 0.12)'], expired: ['#fbbf24', 'rgba(251, 191, 36, 0.12)'], conflict: ['#fbbf24', 'rgba(251, 191, 36, 0.12)'],
  no_email: ['#fbbf24', 'rgba(251, 191, 36, 0.12)'], unmatched: ['#fbbf24', 'rgba(251, 191, 36, 0.12)'], waiting: [],
};
const SENDABLE = ['ready', 'failed', 'expired'];
const GROUPS = [
  { key: 'all', label: 'All', has: () => true },
  { key: 'ready', label: 'Ready', has: s => SENDABLE.includes(s) },
  { key: 'sent', label: 'Sent', has: s => s === 'sent' },
  { key: 'claimed', label: 'Claimed', has: s => s === 'claimed' },
  { key: 'todo', label: 'Not ready', has: s => ['no_email', 'conflict', 'unmatched', 'waiting'].includes(s) },
];
const ORDER = ['failed', 'ready', 'expired', 'conflict', 'no_email', 'unmatched', 'waiting', 'sent', 'claimed'];

function explain(p) {
  switch (p.state) {
    case 'ready': return `Results from ${p.games} game${p.games === 1 ? '' : 's'}, latest ${fmtDate(p.last_game)}`;
    case 'failed': return `The email didn’t go out${p.sent?.error ? `: ${p.sent.error}` : ''}`;
    case 'expired': return `Emailed ${fmtDate(p.sent.at)}. The link ran out before anyone used it.`;
    case 'sent': return `Emailed ${fmtDateTime(p.sent.at)}${p.sent.by ? ` by ${p.sent.by}` : ''}. Not used yet; works until ${fmtDate(p.sent.expires_at)}.`;
    case 'claimed': return `Claimed ${fmtDate(p.claimed.at)} by ${p.claimed.email}`;
    case 'waiting': return 'Nothing has been released to this profile yet';
    case 'conflict': return `Their teams have different emails: ${p.emails.join(' and ')}. Enter the right one.`;
    case 'unmatched': return 'Confirm who this is under Teams & identity first';
    default: return 'Add one here, or ask the facility to';
  }
}

export default function ClaimLinksTab({ facilityId, teams, onChanged, onTeams }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [group, setGroup] = useState('all');
  const [team, setTeam] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(null);   // { key, email } — nothing sends while an address is unsaved

  useEffect(() => { api.commandFacilityClaimLinks(facilityId).then(setData).catch(err => setError(err.message)); }, [facilityId]);

  async function run(fn) {
    setBusy(true); setError(''); setNotice('');
    try { await fn(); onChanged(); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  if (!data) return error ? <ErrorNote>{error}</ErrorNote> : <p className="text-sm" style={muted}>Loading…</p>;

  const mine = data.players.filter(p => !team || p.teams.some(t => String(t.id) === team));
  const show = GROUPS.find(g => g.key === group);
  const rows = mine.filter(p => show.has(p.state)).sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state));
  const ready = mine.filter(p => SENDABLE.includes(p.state));
  const parents = new Set(ready.map(p => p.email)).size;

  const send = (players, resend = false) => run(async () => {
    const r = await api.commandFacilitySendClaimLinks(facilityId, { recipients: players.map(p => ({ player_id: p.player_id, email: p.email })), resend });
    setData({ players: r.players, email_ready: r.email_ready });
    setNotice([
      r.sent > 0 && `Sent ${r.sent} claim link${r.sent === 1 ? '' : 's'}`,
      r.skipped.length > 0 && `skipped ${r.skipped.map(s => `${s.name} (${s.reason})`).join(', ')}`,
    ].filter(Boolean).join(' · '));
    if (r.failed.length) setError(`These didn’t send: ${r.failed.join(', ')}. Hover over “Didn’t send” for the reason.`);
  });
  const sendAll = () => window.confirm(`Email ${ready.length} claim link${ready.length === 1 ? '' : 's'} to ${parents} parent${parents === 1 ? '' : 's'}? Each link opens that player’s profile to whoever receives it, so check the addresses first.`) && send(ready);
  const saveEmail = p => run(async () => {
    await api.commandFacilityUpdatePlayer(p.roster_id, { parent_email: editing.email });
    setData(await api.commandFacilityClaimLinks(facilityId));
    setEditing(null);
  });

  return (
    <Panel title="Claim links" testId="claim-links"
      hint="Each link lets a parent make a login and see their player’s profile. A player is ready once they’re matched to a profile, have a parent email, and have released results. Parents with several players get one email."
      aside={<PrimaryButton type="button" disabled={busy || !!editing || !ready.length || !data.email_ready} onClick={sendAll}>
        <span className="inline-flex items-center gap-1.5"><Send size={14} aria-hidden="true" />{busy ? 'Working…' : editing ? 'Save the email first' : ready.length ? `Send ${ready.length} claim link${ready.length === 1 ? '' : 's'}` : 'None ready'}</span>
      </PrimaryButton>}>
      <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
        <FilterChips label="Status" value={group} onChange={g => { setGroup(g); setEditing(null); }} items={GROUPS.map(g => ({ key: g.key, label: g.label, n: mine.filter(p => g.has(p.state)).length }))} />
        <div className="w-48"><Select value={team} onChange={e => { setTeam(e.target.value); setEditing(null); }} aria-label="Team" style={{ padding: '6px 8px' }}>
          <option value="">Every team</option>{teams.map(t => <option key={t.id} value={t.id}>{teamLabel(t)}{t.status === 'archived' ? ' (archived)' : ''}</option>)}
        </Select></div>
      </div>
      <ErrorNote>{error}</ErrorNote>
      {!data.email_ready && <p className="text-sm mb-3" style={{ color: '#fbbf24' }}>Email isn’t set up on this server, so links can’t be sent.</p>}
      {notice && <p className="text-sm mb-3" style={{ color: '#4ade80' }} role="status">{notice}</p>}
      {rows.length === 0 && <p className="text-sm" style={muted}>{data.players.length ? 'Nobody here.' : 'No players on this facility’s teams yet.'}</p>}
      {rows.map(p => (
        <div key={p.key} className="py-2.5 border-t first:border-t-0 grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_8rem_5rem] items-center gap-x-4 gap-y-1.5" style={line} data-testid={`claim-${p.key}`}>
          <div className="min-w-0">
            <p className="text-sm font-bold text-white truncate">{fullName(p)}</p>
            <p className="text-xs truncate" style={faint}>{p.teams.map(t => t.name).join(', ')}</p>
          </div>
          <div className="row-start-2 col-span-2 md:row-start-auto md:col-span-1 min-w-0">
            {editing?.key === p.key ? (
              <form className="flex items-center gap-2" onSubmit={e => { e.preventDefault(); saveEmail(p); }}>
                <TextInput type="email" value={editing.email} onChange={e => setEditing(x => ({ ...x, email: e.target.value }))} autoFocus placeholder="parent@example.com" aria-label={`Parent email for ${fullName(p)}`} style={{ padding: '5px 8px', maxWidth: '18rem' }} />
                <TextButton type="submit" tone="#38bdf8" disabled={busy}>Save</TextButton>
                <TextButton onClick={() => setEditing(null)}>Cancel</TextButton>
              </form>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-sm max-w-full" style={muted}>
                <span className="truncate">{p.emails.join(' · ')}</span>
                {p.state !== 'claimed' && (p.emails.length
                  ? <Tooltip content={p.state === 'sent' ? 'Change it — the link already sent stops working' : 'Change'}><button type="button" className="p-1 cursor-pointer flex" style={faint} aria-label={`Change the parent email for ${fullName(p)}`} onClick={() => setEditing({ key: p.key, email: p.emails.length === 1 ? p.email : '' })}><Pencil size={13} /></button></Tooltip>
                  : <TextButton tone="#38bdf8" onClick={() => setEditing({ key: p.key, email: '' })}>Add email</TextButton>)}
              </span>
            )}
          </div>
          <span className="justify-self-end md:justify-self-start"><Chip tone={TONE[p.state][0]} bg={TONE[p.state][1]} tip={explain(p)}>{p.state_label}</Chip></span>
          <span className="col-span-2 md:col-span-1 md:text-right empty:hidden">
            {SENDABLE.includes(p.state) && <TextButton tone="#38bdf8" disabled={busy || !!editing || !data.email_ready} onClick={() => window.confirm(`Email ${fullName(p)}’s claim link to ${p.email}?`) && send([p])}>Send</TextButton>}
            {p.state === 'sent' && <TextButton disabled={busy || !!editing || !data.email_ready} onClick={() => window.confirm(`Email ${fullName(p)}’s claim link to ${p.email} again?`) && send([p], true)}>Resend</TextButton>}
            {p.state === 'unmatched' && <TextButton tone="#38bdf8" onClick={onTeams}>Match</TextButton>}
          </span>
        </div>
      ))}
    </Panel>
  );
}
