'use client';
// A volume's connected bucket: the fields to connect one (in the create
// dialog and on an existing volume), and the drawer section that shows its
// state, last sync and the actions (sync in either direction, disconnect).
// Same primitives and tokens as VolumesTab; flat, one frame.
import React, { useCallback, useEffect, useState } from 'react';
import { PlatinumSelect } from '@/components/platinum-select';
import {
  SOURCE_PROVIDERS, emptySourceForm, runSummary, sourceBody, sourceFormError, sourceLabel, sourceProviderLabel, volErrorText, volPath, withProvider,
  type SourceForm, type SourceProviderId,
} from '@/lib/volumes';
const h = React.createElement as any;

const fieldCls = 'input w-full';
const labelCls = 'block text-[11px] uppercase tracking-wider text-zinc-500 mb-1.5';

type TestState = { state: 'idle' | 'testing' | 'ok' | 'error'; text?: string };

/** The bucket fields and Test connection. `value`/`onChange` hold the form; `api` runs the test. */
export function BucketFields({ api, value, onChange, disabled }: { api: any; value: SourceForm; onChange: (f: SourceForm) => void; disabled?: boolean }) {
  const [test, setTest] = useState<TestState>({ state: 'idle' });
  const p = SOURCE_PROVIDERS.find((x) => x.id === value.provider)!;
  const set = (k: keyof SourceForm) => (e: any) => { setTest({ state: 'idle' }); onChange({ ...value, [k]: e.target.value }); };
  const formErr = sourceFormError(value);
  const run = async () => {
    if (formErr) return setTest({ state: 'error', text: formErr });
    setTest({ state: 'testing' });
    try {
      const r = await api.post('/v1/volumes/sources/test', { source: sourceBody(value) }, { quiet: true });
      setTest({ state: 'ok', text: r?.objects_found ? `Connected. ${r.objects_found}${r.more ? '+' : ''} objects found.` : 'Connected. No objects under this prefix yet.' });
    } catch (e: any) { setTest({ state: 'error', text: volErrorText(e) }); }
  };
  const input = (id: string, k: keyof SourceForm, props: any = {}) => h('input', {
    id, value: value[k], onChange: set(k), disabled, spellCheck: false, autoComplete: 'off', className: fieldCls + ' font-mono', ...props,
  });
  return h('div', { className: 'flex flex-col gap-3' },
    h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 gap-3' },
      h('div', null,
        h('label', { className: labelCls }, 'Provider'),
        h(PlatinumSelect, {
          value: value.provider, disabled, className: 'w-full',
          onChange: (e: any) => { setTest({ state: 'idle' }); onChange(withProvider(value, e.target.value as SourceProviderId)); },
        }, SOURCE_PROVIDERS.map((o) => h('option', { key: o.id, value: o.id }, o.label)))),
      h('div', null,
        h('label', { className: labelCls, htmlFor: 'src-bucket' }, 'Bucket'),
        input('src-bucket', 'bucket', { placeholder: 'my-bucket' }))),
    h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 gap-3' },
      h('div', null,
        h('label', { className: labelCls, htmlFor: 'src-prefix' }, 'Prefix'),
        input('src-prefix', 'prefix', { placeholder: 'optional, e.g. datasets/' })),
      p.region !== null
        ? h('div', null, h('label', { className: labelCls, htmlFor: 'src-region' }, 'Region'), input('src-region', 'region', { placeholder: p.region }))
        : h('div', null, h('label', { className: labelCls, htmlFor: 'src-endpoint' }, 'Endpoint'),
            input('src-endpoint', 'endpoint', p.endpoint === '' ? { placeholder: p.endpointHint } : { readOnly: true, className: fieldCls + ' font-mono text-zinc-500' }))),
    p.region !== null && p.endpoint === '' && h('div', null,
      h('label', { className: labelCls, htmlFor: 'src-endpoint2' }, 'Endpoint'),
      input('src-endpoint2', 'endpoint', { placeholder: p.endpointHint })),
    h('div', { className: 'grid grid-cols-1 sm:grid-cols-2 gap-3' },
      // Keep browsers and password managers out: Chrome filled a saved email into the access key.
      h('div', null, h('label', { className: labelCls, htmlFor: 'src-key' }, 'Access key'),
        input('src-key', 'accessKeyId', { autoComplete: 'off', 'data-1p-ignore': 'true', 'data-lpignore': 'true' })),
      h('div', null, h('label', { className: labelCls, htmlFor: 'src-secret' }, 'Secret'),
        input('src-secret', 'secretAccessKey', { type: 'password', autoComplete: 'new-password', 'data-1p-ignore': 'true', 'data-lpignore': 'true' }))),
    h('div', { className: 'flex items-center gap-3 min-h-[28px]' },
      h('button', { type: 'button', className: 'btn-secondary text-[12px]', onClick: run, disabled: disabled || test.state === 'testing' },
        test.state === 'testing' ? 'Testing…' : 'Test connection'),
      test.text && h('span', { className: 'text-[12px] ' + (test.state === 'ok' ? 'text-emerald-300' : 'text-red-300'), role: 'status' }, test.text)));
}

const stateBadge = (s: any) => {
  if (s.state === 'importing') return h('span', { className: 'badge b-run' }, 'importing');
  if (s.state === 'exporting') return h('span', { className: 'badge b-run' }, 'exporting');
  if (s.state === 'error') return h('span', { className: 'badge b-err', title: s.error?.message }, 'error');
  return h('span', { className: 'badge b-stop' }, 'ready');
};

/** The row badge for a volume with a connected bucket. */
export function SourceBadge({ source }: { source: any }) {
  if (!source) return null;
  const busy = source.state === 'importing' || source.state === 'exporting';
  return h('span', {
    className: 'badge ml-2 shrink-0 ' + (busy ? 'b-run' : source.state === 'error' ? 'b-err' : 'b-stop'),
    title: `${sourceProviderLabel(source.provider)} · ${sourceLabel(source)}`,
  }, busy ? source.state : source.state === 'error' ? 'sync error' : 'bucket');
}

/** Connect a bucket to an existing volume. */
function ConnectModal({ api, ui, vol, onClose, onDone }: any) {
  const { Modal } = ui;
  const [form, setForm] = useState<SourceForm>(emptySourceForm());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const formErr = sourceFormError(form);
  const submit = async () => {
    if (formErr || busy) return;
    setBusy(true); setErr('');
    try { onDone(await api.post(volPath(vol, '/source'), sourceBody(form), { quiet: true })); }
    catch (e: any) { setErr(volErrorText(e)); setBusy(false); }
  };
  const footer = h(React.Fragment, null,
    h('button', { className: 'btn-ghost', onClick: onClose, disabled: busy }, 'Cancel'),
    h('button', { className: 'btn-primary', onClick: submit, disabled: busy || !!formErr }, busy ? 'Connecting…' : 'Connect and import'));
  return h(Modal, { title: 'Connect a bucket', subtitle: 'Its objects are copied in as files. Changed files can be copied back.', onClose: () => { if (!busy) onClose(); }, footer },
    h('div', { className: 'flex flex-col gap-3' },
      h(BucketFields, { api, value: form, onChange: setForm, disabled: busy }),
      err ? h('div', { className: 'text-[12px] text-red-300' }, err) : null));
}

/** The drawer section: the connected bucket and its last sync, or a way to connect one. */
export function SourceSection({ api, ui, vol, shared, initial, onChanged }: any) {
  const { confirm, toast, fmtDate } = ui;
  const [s, setS] = useState<any | null | undefined>(initial === undefined ? undefined : initial);
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState('');
  const load = useCallback(async () => {
    try { setS(await api.get(volPath(vol, '/source'), { quiet: true })); }
    catch (e: any) { if (e?.status === 404 || e?.body?.code === 'source_not_found') setS(null); }
  }, [api, vol]);
  useEffect(() => { load(); }, [load]);
  // A run moves on its own; follow it while one is going.
  useEffect(() => {
    if (!s || (s.state !== 'importing' && s.state !== 'exporting')) return;
    const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 2000);
    return () => clearInterval(t);
  }, [s, load]);
  const prevState = React.useRef<string | null>(null);
  useEffect(() => {
    if (prevState.current && (prevState.current === 'importing' || prevState.current === 'exporting') && s && s.state !== prevState.current) onChanged?.();
    prevState.current = s?.state ?? null;
  }, [s, onChanged]);

  const sync = async (direction: 'import' | 'export') => {
    setBusy(direction);
    try { await api.post(volPath(vol, '/source/sync'), { direction }, { quiet: true }); await load(); }
    catch (e: any) { toast.error(volErrorText(e)); }
    finally { setBusy(''); }
  };
  const disconnect = async () => {
    const ok = await confirm({
      title: `Disconnect ${s.bucket}?`,
      body: 'Syncing stops and the keys are forgotten. The files stay in the volume and the objects stay in the bucket.',
      confirmLabel: 'Disconnect', danger: true,
      action: () => api.del(volPath(vol, '/source'), { quiet: true }).catch((e: any) => { throw new Error(volErrorText(e)); }),
    });
    if (!ok) return;
    toast.success('Disconnected');
    setS(null);
  };

  const row = (label: string, val: any, title?: string) => h('div', { key: label, className: 'flex items-center justify-between gap-4 py-1.5 text-[12.5px]' },
    h('span', { className: 'text-zinc-500 shrink-0' }, label),
    h('span', { className: 'flex items-center min-w-0 justify-end text-zinc-200', title }, val));

  if (s === undefined) return null;
  const head = h('div', { className: 'text-[11px] uppercase tracking-wider text-zinc-500 mb-1' }, 'Bucket');
  if (s === null) {
    return h('div', { className: 'border-t border-zinc-900 pt-3 mt-3' },
      head,
      // A shared volume cannot sync a bucket yet (the API answers 422
      // source_unsupported): say so instead of offering Connect.
      shared
        ? h('div', { className: 'py-1.5 text-[12.5px] text-zinc-500' }, 'Bucket sync is coming soon for shared volumes.')
        : h('div', { className: 'flex items-center justify-between gap-3 py-1.5 text-[12.5px]' },
            h('span', { className: 'text-zinc-500' }, 'None connected'),
            h('button', { className: 'btn-ghost text-[11px]', onClick: () => setConnecting(true) }, 'Connect')),
      connecting && h(ConnectModal, { api, ui, vol, onClose: () => setConnecting(false), onDone: (v: any) => { setConnecting(false); setS(v); toast.success('Connected; importing'); } }));
  }
  const running = s.state === 'importing' || s.state === 'exporting';
  const last = s.last_run;
  const lastAt = [s.last_import_at, s.last_export_at].filter(Boolean).sort().pop();
  return h('div', { className: 'border-t border-zinc-900 pt-3 mt-3' },
    head,
    row('Source', h('span', { className: 'truncate font-mono text-[12px]', title: `${sourceProviderLabel(s.provider)} · ${s.endpoint}` }, sourceLabel(s))),
    row('State', stateBadge(s), s.error?.message),
    row('Last sync', lastAt ? fmtDate(lastAt) : 'never'),
    // The summary can be longer than the column: it wraps, right-aligned, rather than being cut.
    last && h('div', { className: 'flex items-start justify-between gap-4 py-1.5 text-[12.5px]' },
      h('span', { className: 'text-zinc-500 shrink-0' }, 'Last run'),
      h('span', { className: 'text-zinc-200 tabular-nums text-right min-w-0 break-words' }, `${last.direction} · ${runSummary(last)}`)),
    s.error?.message && h('div', { className: 'text-[12px] text-red-300 py-1' }, s.error.message),
    last?.conflicts > 0 && h('ul', { className: 'py-1 max-h-32 overflow-y-auto' },
      last.problems.filter((p: any) => /both/.test(p.reason)).slice(0, 20).map((p: any) =>
        h('li', { key: p.path, className: 'font-mono text-[11.5px] text-amber-300/90 truncate', title: p.reason }, p.path))),
    h('div', { className: 'flex flex-wrap items-center gap-1 pt-1.5 -ml-2' },
      h('button', { className: 'btn-ghost text-[12px]', onClick: () => sync('import'), disabled: running || !!busy }, busy === 'import' ? 'Starting…' : 'Import now'),
      h('button', { className: 'btn-ghost text-[12px]', onClick: () => sync('export'), disabled: running || !!busy }, busy === 'export' ? 'Starting…' : 'Export now'),
      h('button', { className: 'btn-ghost danger text-[12px] ml-auto', onClick: disconnect, disabled: running }, 'Disconnect')));
}
