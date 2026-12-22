/* eslint-disable i18next/no-literal-string -- rapidraw-web panel, English only for now */
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { AlertTriangle, Check, ExternalLink, Layers, Loader2, Sparkles, X } from 'lucide-react';
import { toast } from 'react-toastify';
import Button from '../ui/Button';
import Input from '../ui/Input';

/**
 * AI Editor → Studio: finished concert pictures made by several programs together (rrweb/relay/studio.mjs). The same
 * looks AI clients use through rapidraw_studio.
 */
interface StudioProgram {
  name: string;
  title: string;
  does: string;
  installed: boolean;
  version?: string;
  problem?: string;
  get?: string;
}
interface StudioLook {
  id: string;
  title: string;
  description: string;
  needsTitle: boolean;
  needsPerformer: boolean;
  available: boolean;
  missing: string[];
}
interface StudioInfo {
  programs: StudioProgram[];
  looks: StudioLook[];
}
interface StudioResult {
  path: string;
  look: string;
  ok?: boolean;
  error?: string;
  output?: string;
  master?: string;
}
interface StudioJob {
  jobId: string;
  state: string;
  done: number;
  total: number;
  error?: string;
  results: StudioResult[];
  log: string[];
}

const TITLE_LOOKS = new Set(['headliner', 'gig-poster']);
const TITLE_STYLES = ['chrome', 'gold', 'neon', 'fire'] as const;
const STRENGTHS = [
  { label: 'Subtle', value: 0.6 },
  { label: 'Normal', value: 1 },
  { label: 'Wild', value: 1.4 },
];
const RUNNING = new Set(['running', 'queued']);
const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;
// the relay's download address: checks the same photo folders as the Files tab
const fileUrl = (path: string) => `/fm/dl?path=${encodeURIComponent(path)}`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const chip = (on: boolean) =>
  `rounded-md border px-2.5 py-1 text-[11px] transition-colors ${
    on
      ? 'border-accent bg-accent/15 text-text-primary'
      : 'border-border-color text-text-secondary hover:text-text-primary'
  }`;

export default function StudioPanel({ paths, onOpen }: { paths: string[]; onOpen(path: string): void }) {
  const [info, setInfo] = useState<StudioInfo | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const [titleStyle, setTitleStyle] = useState<(typeof TITLE_STYLES)[number]>('chrome');
  const [strength, setStrength] = useState(1);
  const [ownColors, setOwnColors] = useState(false);
  const [colors, setColors] = useState(['#ff7a2a', '#27c7ff']);
  const [layers, setLayers] = useState(true);
  const [starting, setStarting] = useState(false);
  const [job, setJob] = useState<StudioJob | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    invoke<StudioInfo>('__rr_studio_info')
      .then((i) => mounted.current && setInfo(i))
      .catch(() => mounted.current && setUnavailable(true));
    return () => {
      mounted.current = false;
    };
  }, []);

  const jobId = job && RUNNING.has(job.state) ? job.jobId : null;
  useEffect(() => {
    if (!jobId) return;
    const timer = setInterval(() => {
      invoke<StudioJob | null>('__rr_studio_job', { jobId })
        .then((j) => mounted.current && j && setJob(j))
        .catch(() => undefined);
    }, 1500);
    return () => clearInterval(timer);
  }, [jobId]);

  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  const wantsTitle = chosen.some((id) => TITLE_LOOKS.has(id));
  const titleMissing = !title.trim() && !!info?.looks.some((l) => l.needsTitle && chosen.includes(l.id));

  const start = useCallback(async () => {
    setStarting(true);
    try {
      setJob(
        await invoke<StudioJob>('__rr_studio_start', {
          paths,
          looks: chosen,
          strength,
          master: layers ? 'psd' : 'none',
          ...(title.trim() ? { title: title.trim(), titleStyle } : {}),
          ...(ownColors ? { colors } : {}),
        }),
      );
    } catch (e) {
      toast.error(message(e));
    } finally {
      setStarting(false);
    }
  }, [paths, chosen, strength, layers, title, titleStyle, ownColors, colors]);

  const cancel = () => {
    if (jobId) invoke('__rr_studio_cancel', { jobId }).catch((e) => toast.error(message(e)));
  };

  if (unavailable) {
    return (
      <p className="p-6 text-[11px] leading-relaxed text-text-secondary">
        The Studio is part of RapidRAW Web: start RapidRAW Web Bridge and open RapidRAW in the browser.
      </p>
    );
  }
  if (!info) {
    return (
      <div className="flex items-center gap-2 p-6 text-[11px] text-text-secondary">
        <Loader2 size={13} className="animate-spin" /> Looking for PhotoCraft, GIMP and Blender…
      </div>
    );
  }

  const results = job?.results ?? [];
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      <div className="mx-auto max-w-4xl space-y-4">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-text-primary">
            <Layers size={14} className="text-accent" /> Studio
          </h3>
          <p className="mt-1 text-[11px] leading-relaxed text-text-secondary">
            Pick one or more looks. RapidRAW develops the photo and finds the performer, Blender adds light and 3D
            letters, GIMP the effects, and PhotoCraft builds the layers. Your photo and its edit stay as they are: every
            look becomes a new picture in a Studio folder next to the photo.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {info.programs.map((p) => (
              <span
                key={p.name}
                data-tooltip={p.problem ?? p.does}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] ${
                  p.installed ? 'border-border-color text-text-secondary' : 'border-amber-500/40 text-amber-300'
                }`}
              >
                {p.installed ? <Check size={10} /> : <AlertTriangle size={10} />}
                {p.title} {p.installed ? p.version : 'is not on the server'}
                {!p.installed && p.get && (
                  <a
                    href={p.get}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-0.5 underline"
                  >
                    get it <ExternalLink size={9} />
                  </a>
                )}
              </span>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {info.looks.map((l) => {
            const on = chosen.includes(l.id);
            return (
              <button
                key={l.id}
                type="button"
                disabled={!l.available}
                aria-pressed={on}
                onClick={() => toggle(l.id)}
                className={`rounded-lg border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                  on ? 'border-accent bg-accent/10' : 'border-border-color bg-bg-primary/40 hover:border-accent/60'
                }`}
              >
                <span className="flex items-center justify-between text-[12px] font-semibold text-text-primary">
                  {l.title}
                  {on && <Check size={13} className="text-accent" />}
                </span>
                <span className="mt-1 block text-[10px] leading-relaxed text-text-secondary">{l.description}</span>
                {!l.available && (
                  <span className="mt-1 block text-[10px] text-amber-300">
                    Needs {l.missing.map((m) => info.programs.find((p) => p.name === m)?.title ?? m).join(' and ')}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-end gap-x-6 gap-y-3 rounded-lg border border-border-color bg-bg-primary/40 p-3">
          <div>
            <p className="mb-1 text-[10px] text-text-secondary">Effect</p>
            <div className="flex gap-1">
              {STRENGTHS.map((s) => (
                <button
                  key={s.value}
                  type="button"
                  aria-pressed={strength === s.value}
                  className={chip(strength === s.value)}
                  onClick={() => setStrength(s.value)}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>
          <div>
            <p className="mb-1 text-[10px] text-text-secondary">Colours of the light</p>
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-pressed={!ownColors}
                className={chip(!ownColors)}
                onClick={() => setOwnColors(false)}
              >
                From the photo
              </button>
              <button
                type="button"
                aria-pressed={ownColors}
                className={chip(ownColors)}
                onClick={() => setOwnColors(true)}
              >
                My own
              </button>
              {ownColors &&
                colors.map((c, i) => (
                  <input
                    key={i}
                    type="color"
                    value={c}
                    aria-label={`Light colour ${i + 1}`}
                    onChange={(e) => setColors((all) => all.map((x, k) => (k === i ? e.target.value : x)))}
                    className="h-6 w-8 cursor-pointer rounded border border-border-color bg-transparent"
                  />
                ))}
            </div>
          </div>
          <div>
            <p className="mb-1 text-[10px] text-text-secondary">Save</p>
            <button
              type="button"
              aria-pressed={layers}
              data-tooltip="100 to 200 MB per picture. Opens in PhotoCraft, GIMP, Krita and Photoshop."
              className={chip(layers)}
              onClick={() => setLayers((on) => !on)}
            >
              Layers too (PSD)
            </button>
          </div>
          {wantsTitle && (
            <div className="min-w-56 flex-1">
              <p className="mb-1 text-[10px] text-text-secondary">Band or artist name</p>
              <div className="flex items-center gap-1">
                <Input
                  value={title}
                  placeholder="As it should stand on the picture"
                  onChange={(e) => setTitle(e.target.value.slice(0, 60))}
                />
                {chosen.includes('headliner') &&
                  TITLE_STYLES.map((s) => (
                    <button
                      key={s}
                      type="button"
                      aria-pressed={titleStyle === s}
                      className={`${chip(titleStyle === s)} capitalize`}
                      onClick={() => setTitleStyle(s)}
                    >
                      {s}
                    </button>
                  ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button
            onClick={() => void start()}
            disabled={starting || !!jobId || !paths.length || !chosen.length || titleMissing}
          >
            {starting || jobId ? (
              <Loader2 size={14} className="mr-1.5 animate-spin" />
            ) : (
              <Sparkles size={14} className="mr-1.5" />
            )}
            {paths.length * chosen.length > 1 ? `Create ${paths.length * chosen.length} pictures` : 'Create picture'}
          </Button>
          {jobId && (
            <button
              type="button"
              onClick={cancel}
              className="inline-flex items-center gap-1 text-[11px] text-text-secondary hover:text-text-primary"
            >
              <X size={12} /> Stop
            </button>
          )}
          <span className="text-[11px] text-text-secondary" aria-live="polite">
            {!paths.length && 'Select one or more photos in the library first.'}
            {!!paths.length && !job && `${paths.length} photo${paths.length === 1 ? '' : 's'} selected`}
            {job &&
              jobId &&
              `${job.done} of ${job.total} done · ${job.log.at(-1)?.slice(9) ?? 'waiting for other work'}`}
            {job && !jobId && job.error}
          </span>
        </div>

        {!!results.length && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {results.map((r) => {
              const name = info.looks.find((l) => l.id === r.look)?.title ?? r.look;
              return r.output ? (
                <figure
                  key={r.output}
                  className="overflow-hidden rounded-lg border border-border-color bg-bg-primary/40"
                >
                  <button type="button" className="block w-full" onClick={() => onOpen(r.output as string)}>
                    <img src={fileUrl(r.output)} alt={`${name}: ${fileName(r.path)}`} className="w-full" />
                  </button>
                  <figcaption className="flex items-center gap-2 px-3 py-2 text-[11px] text-text-secondary">
                    <span className="min-w-0 truncate" data-tooltip={r.master ? `Layers: ${r.master}` : r.output}>
                      <b className="text-text-primary">{name}</b> · {fileName(r.output)}
                    </span>
                    <a href={fileUrl(r.output)} download className="ml-auto shrink-0 hover:text-text-primary">
                      Download
                    </a>
                    <button type="button" className="shrink-0 text-accent" onClick={() => onOpen(r.output as string)}>
                      Open in RapidRAW
                    </button>
                  </figcaption>
                </figure>
              ) : (
                <p
                  key={`${r.path}|${r.look}`}
                  className="rounded-lg border border-amber-500/40 p-3 text-[11px] text-amber-300"
                >
                  {name}, {fileName(r.path)}: {r.error}
                </p>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
