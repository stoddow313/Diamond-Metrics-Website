// Who played for one side of a game: batting order (continuous batting, any
// length), players who didn't bat, positions, and the pitchers in the order
// they pitched with the inning each came in. Players come from that team's
// roster; anyone else is added as a guest by name.
import { useState } from 'react';
import { ChevronUp, ChevronDown, X, Plus, UserPlus } from 'lucide-react';
import { Tooltip } from '../../components/Tooltip';
import { TextInput, Select, GhostButton } from '../../components/admin/ui';
import { Card, SectionTitle } from '../intake/ui';
import { Verified, Chip, TextButton } from './shared';
import { muted, faint, line, fullName } from './format';

let guestSeq = 0;
const move = (list, from, to) => {
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  const [x] = next.splice(from, 1);
  next.splice(to, 0, x);
  return next;
};

function IconButton({ label, onClick, children, disabled }) {
  return (
    <Tooltip content={label}>
      <button type="button" onClick={onClick} disabled={disabled} aria-label={label}
        className="p-1 rounded cursor-pointer hover:bg-slate-800 disabled:opacity-30 disabled:cursor-default" style={faint}>{children}</button>
    </Tooltip>
  );
}

// value: { players: [{ key, roster_id, first_name, last_name, jersey, position, batting, is_guest, verified }], pitchers: [{ key, entered_inning }] }
export default function LineupSide({ side, value, onChange, positions, readOnly = false, optional = false }) {
  const [open, setOpen] = useState(!optional || value.players.length > 0);
  const [guest, setGuest] = useState({ first_name: '', last_name: '', jersey: '' });
  const batting = value.players.filter(p => p.batting);
  const bench = value.players.filter(p => !p.batting);
  const inGame = new Set(value.players.map(p => p.key));
  const available = side.roster.filter(r => !inGame.has(`r${r.id}`));
  const pitching = new Set(value.pitchers.map(p => p.key));

  const setPlayers = players => onChange({ players, pitchers: value.pitchers.filter(pt => players.some(p => p.key === pt.key)) });
  const ordered = (bat, rest) => setPlayers([...bat, ...rest]);
  const patch = (key, fields) => onChange({ ...value, players: value.players.map(p => (p.key === key ? { ...p, ...fields } : p)) });
  // Roster players join the end of the batting order.
  const add = list => {
    const rows = list.map(r => ({ key: `r${r.id}`, roster_id: r.id, first_name: r.first_name, last_name: r.last_name, jersey: r.jersey || '', position: '', batting: true, is_guest: false, verified: r.verified }));
    ordered([...batting, ...rows], bench);
  };
  const addGuest = () => {
    if (!guest.first_name.trim() && !guest.last_name.trim()) return;
    ordered([...batting, { key: `n${++guestSeq}`, roster_id: null, ...guest, first_name: guest.first_name.trim(), last_name: guest.last_name.trim(), position: '', batting: true, is_guest: true }], bench);
    setGuest({ first_name: '', last_name: '', jersey: '' });
  };
  const setPitchers = pitchers => onChange({ ...value, pitchers });

  const title = (
    <span className="inline-flex items-baseline gap-x-2 flex-wrap">
      {side.name || (side.side === 'home' ? 'Home team' : 'Away team')}
      <span className="normal-case tracking-normal font-normal text-xs whitespace-nowrap" style={faint}>{batting.length} batting{bench.length ? ` · ${bench.length} didn’t bat` : ''}</span>
    </span>
  );

  if (optional && !open && !readOnly) {
    return (
      <Card className="px-5 pt-5 pb-2">
        <SectionTitle hint="Optional — the other team’s batters and pitchers help us label every at-bat."
          aside={<GhostButton type="button" className="whitespace-nowrap shrink-0" onClick={() => setOpen(true)}>Add their lineup</GhostButton>}>
          {title}
        </SectionTitle>
      </Card>
    );
  }

  const playerRow = (p, i, list, inOrder) => (
    // On a phone the move/bench controls wrap under the name rather than squeeze it out.
    <div key={p.key} className="py-2 border-t first:border-t-0 flex flex-wrap items-center gap-x-2 gap-y-1" style={line} data-testid={`lineup-${side.side}-${p.key}`}>
      <span className="w-6 text-right text-xs font-bold shrink-0" style={inOrder ? { color: '#38bdf8' } : faint}>{inOrder ? i + 1 : '—'}</span>
      {readOnly ? <span className="w-12 text-xs font-mono text-center" style={muted}>{p.jersey ? `#${p.jersey}` : ''}</span> : (
        <div className="w-14 shrink-0"><TextInput value={p.jersey} onChange={e => patch(p.key, { jersey: e.target.value })} placeholder="#" maxLength={3} aria-label={`${fullName(p)} jersey`} style={{ padding: '5px 6px', textAlign: 'center' }} /></div>
      )}
      <span className="flex-1 min-w-[7rem] text-sm font-bold text-white inline-flex items-center gap-1.5">
        {fullName(p) || 'Unnamed'}{p.verified && <Verified size={13} />}{p.is_guest && <Chip tip="Not on this team’s roster">Guest</Chip>}
      </span>
      {readOnly ? <span className="w-16 text-xs font-bold text-right" style={{ color: '#cfe8ff' }}>{p.position}</span> : (
        <div className="w-20 shrink-0">
          <Select value={p.position} onChange={e => patch(p.key, { position: e.target.value })} aria-label={`${fullName(p)} position`} style={{ padding: '5px 6px' }}>
            <option value="">Pos</option>
            {positions.map(x => <option key={x} value={x}>{x}</option>)}
          </Select>
        </div>
      )}
      {!readOnly && (
        <div className="flex items-center shrink-0 ml-auto">
          {inOrder ? (
            <>
              <IconButton label="Move up" disabled={i === 0} onClick={() => ordered(move(batting, i, i - 1), bench)}><ChevronUp size={15} /></IconButton>
              <IconButton label="Move down" disabled={i === list.length - 1} onClick={() => ordered(move(batting, i, i + 1), bench)}><ChevronDown size={15} /></IconButton>
              <Tooltip content="Played but didn’t bat"><TextButton className="mx-1.5" onClick={() => ordered(batting.filter(x => x.key !== p.key), [...bench, { ...p, batting: false }])}>Bench</TextButton></Tooltip>
            </>
          ) : <TextButton tone="#38bdf8" className="mx-1.5" onClick={() => ordered([...batting, { ...p, batting: true }], bench.filter(x => x.key !== p.key))}>Bat</TextButton>}
          <IconButton label="Take out of this game" onClick={() => setPlayers(value.players.filter(x => x.key !== p.key))}><X size={15} /></IconButton>
        </div>
      )}
    </div>
  );

  return (
    <Card className="p-5" data-testid={`lineup-${side.side}`}>
      <SectionTitle hint="Batting order top to bottom. Continuous batting is fine — list everyone who batted. “Bench” is for players who played without batting.">{title}</SectionTitle>

      {batting.length === 0 && bench.length === 0 && <p className="text-sm py-1" style={faint}>No players yet.</p>}
      <div className="flex flex-col">{batting.map((p, i) => playerRow(p, i, batting, true))}</div>
      {bench.length > 0 && (
        <div className="mt-3">
          <p className="text-[11px] font-bold uppercase tracking-wider mb-1" style={faint}>Didn’t bat</p>
          <div className="flex flex-col">{bench.map((p, i) => playerRow(p, i, bench, false))}</div>
        </div>
      )}

      {!readOnly && (
        <div className="mt-4 pt-4 border-t flex flex-col gap-3" style={line}>
          {available.length > 0 && (
            <div>
              <div className="flex items-center justify-between gap-3 mb-2">
                <p className="text-xs font-bold" style={{ color: '#cfe8ff' }}>Roster</p>
                {value.players.length === 0 && <TextButton tone="#38bdf8" onClick={() => add(available)}>Add everyone</TextButton>}
              </div>
              <div className="flex gap-1.5 flex-wrap">
                {available.map(r => (
                  <button key={r.id} type="button" onClick={() => add([r])} data-testid={`add-${side.side}-${r.id}`}
                    className="inline-flex items-center gap-1 text-xs font-bold px-2.5 py-1 rounded-full border cursor-pointer hover:bg-slate-800" style={{ borderColor: '#334155', color: '#cfe8ff' }}>
                    <Plus size={12} aria-hidden="true" />{r.jersey ? `#${r.jersey} ` : ''}{fullName(r)}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="flex items-center gap-2 flex-wrap">
            <div className="w-28"><TextInput value={guest.first_name} onChange={e => setGuest(g => ({ ...g, first_name: e.target.value }))} placeholder="First" aria-label="Guest first name" style={{ padding: '5px 8px' }} /></div>
            <div className="w-32"><TextInput value={guest.last_name} onChange={e => setGuest(g => ({ ...g, last_name: e.target.value }))} placeholder="Last" aria-label="Guest last name" style={{ padding: '5px 8px' }}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addGuest(); } }} /></div>
            <div className="w-14"><TextInput value={guest.jersey} onChange={e => setGuest(g => ({ ...g, jersey: e.target.value }))} placeholder="#" maxLength={3} aria-label="Guest jersey" style={{ padding: '5px 6px' }} /></div>
            <Tooltip content={side.facility_team ? 'Someone not on this roster — a pickup player.' : 'Add a player by name.'}>
              <button type="button" onClick={addGuest} className="inline-flex items-center gap-1 text-xs font-bold cursor-pointer hover:underline" style={{ color: '#38bdf8' }}>
                <UserPlus size={13} aria-hidden="true" />{side.facility_team ? 'Add guest' : 'Add player'}
              </button>
            </Tooltip>
          </div>
        </div>
      )}

      <div className="mt-5 pt-4 border-t" style={line}>
        <p className="text-[11px] font-bold uppercase tracking-wider mb-1 flex items-center gap-1.5" style={faint}>Pitchers</p>
        {value.pitchers.length === 0 && <p className="text-sm py-1" style={faint}>{readOnly ? 'Not listed.' : 'Add the starter, then each reliever in order.'}</p>}
        {value.pitchers.map((pt, i) => {
          const p = value.players.find(x => x.key === pt.key);
          if (!p) return null;
          return (
            <div key={pt.key} className="py-2 border-t first:border-t-0 flex flex-wrap items-center gap-x-2 gap-y-1" style={line} data-testid={`pitcher-${side.side}-${i}`}>
              <span className="w-6 text-right text-xs font-bold shrink-0" style={{ color: '#38bdf8' }}>{i + 1}</span>
              <span className="flex-1 min-w-[7rem] text-sm font-bold text-white">{p.jersey ? `#${p.jersey} ` : ''}{fullName(p)}</span>
              <div className="flex items-center gap-2 shrink-0 ml-auto">
                {i === 0 ? <span className="text-xs" style={muted}>Starter</span> : readOnly ? (
                  <span className="text-xs" style={muted}>{pt.entered_inning ? `In the ${ordinal(pt.entered_inning)}` : 'Inning unknown'}</span>
                ) : (
                  <label className="flex items-center gap-1.5 text-xs" style={muted}>
                    In inning
                    <Tooltip content="Leave blank if you’re not sure."><span className="w-14 inline-block">
                      <TextInput value={pt.entered_inning ?? ''} inputMode="numeric" maxLength={2} placeholder="?" aria-label={`${fullName(p)} entered in inning`} style={{ padding: '5px 6px', textAlign: 'center' }}
                        onChange={e => setPitchers(value.pitchers.map(x => (x.key === pt.key ? { ...x, entered_inning: e.target.value.replace(/\D/g, '') } : x)))} />
                    </span></Tooltip>
                  </label>
                )}
                {!readOnly && (
                  <div className="flex items-center">
                    <IconButton label="Earlier" disabled={i === 0} onClick={() => setPitchers(move(value.pitchers, i, i - 1))}><ChevronUp size={15} /></IconButton>
                    <IconButton label="Later" disabled={i === value.pitchers.length - 1} onClick={() => setPitchers(move(value.pitchers, i, i + 1))}><ChevronDown size={15} /></IconButton>
                    <IconButton label="Remove pitcher" onClick={() => setPitchers(value.pitchers.filter(x => x.key !== pt.key))}><X size={15} /></IconButton>
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {!readOnly && value.players.some(p => !pitching.has(p.key)) && (
          <div className="w-64 mt-2">
            <Select value="" onChange={e => e.target.value && setPitchers([...value.pitchers, { key: e.target.value, entered_inning: '' }])} aria-label={`Add a ${side.side} pitcher`} data-testid={`add-pitcher-${side.side}`}>
              <option value="">{value.pitchers.length ? '+ Reliever…' : '+ Starting pitcher…'}</option>
              {value.players.filter(p => !pitching.has(p.key)).map(p => <option key={p.key} value={p.key}>{p.jersey ? `#${p.jersey} ` : ''}{fullName(p)}</option>)}
            </Select>
          </div>
        )}
      </div>
    </Card>
  );
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}
