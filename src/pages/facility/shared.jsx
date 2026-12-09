// Small pieces shared by the facility workspace pages (docs/COMMAND_OPS.md
// §3.26). Everything else comes from the intake and admin UI kits so the
// workspace looks like the rest of the product.
import { useState } from 'react';
import { BadgeCheck, Copy, Check } from 'lucide-react';
import { Tooltip } from '../../components/Tooltip';

// A roster player Diamond Metrics has matched to a permanent profile.
export function Verified({ size = 14 }) {
  return (
    <Tooltip content="Confirmed by Diamond Metrics" className="rounded-full">
      <BadgeCheck size={size} strokeWidth={2.4} style={{ color: '#4ade80' }} aria-label="Confirmed" />
    </Tooltip>
  );
}

export function Chip({ children, tone = '#94a3b8', bg = 'rgba(148, 163, 184, 0.12)', tip }) {
  const chip = <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full whitespace-nowrap" style={{ backgroundColor: bg, color: tone }}>{children}</span>;
  return tip ? <Tooltip content={tip} className="rounded-full">{chip}</Tooltip> : chip;
}

export function FilterChips({ items, value, onChange, label }) {
  return (
    <div className="flex gap-1.5 flex-wrap" role="tablist" aria-label={label}>
      {items.map(c => (
        <button key={c.key} type="button" role="tab" aria-selected={value === c.key} onClick={() => onChange(c.key)}
          className="px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer border"
          style={value === c.key ? { backgroundColor: 'rgba(56, 189, 248, 0.15)', borderColor: '#38bdf8', color: '#38bdf8' } : { borderColor: '#1e3a5f', color: '#94a3b8' }}>
          {c.label}{c.n != null && <span className="ml-1.5" style={{ color: c.n ? '#e2e8f0' : '#475569' }}>{c.n}</span>}
        </button>
      ))}
    </div>
  );
}

export function CopyLink({ token, reset }) {
  const [copied, setCopied] = useState(false);
  const url = `${window.location.origin}/claim-staff/${token}`;
  return (
    <Tooltip content={reset ? 'A link to set a new password. Send it to them.' : 'Their invite link — send it to them to create a login.'}>
      <button type="button" className="inline-flex items-center gap-1 text-xs font-bold hover:underline cursor-pointer" style={{ color: '#38bdf8' }}
        onClick={async () => { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 2000); }}>
        {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        {copied ? 'Copied' : reset ? 'Copy reset link' : 'Copy invite link'}
      </button>
    </Tooltip>
  );
}

// A quiet text button (Remove, Restore, Edit).
export function TextButton({ children, tone = '#64748b', ...props }) {
  return <button type="button" {...props} className={`text-xs font-bold hover:underline cursor-pointer disabled:opacity-50 ${props.className || ''}`} style={{ color: tone, ...props.style }}>{children}</button>;
}

