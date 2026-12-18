import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useTranslation } from 'react-i18next';
import {
  Loader2,
  Palette,
  Sparkles,
  GraduationCap,
  Trash2,
  Check,
  Wand2,
  AlertCircle,
  Tag,
  Pencil,
  Save,
  X,
  Dices,
  History,
  Settings,
  Server,
  KeyRound,
  Play,
  SlidersHorizontal,
  Image as ImageIcon,
} from 'lucide-react';
import { toast } from 'react-toastify';
import { Invokes } from '../../types/invokes';
import type {
  AutoStyleSummary,
  PromptAiConfig,
  PromptAiStatus,
  SidecarSnapshot,
  StyleAssignment,
  StyleMatch,
  StyleProfile,
  StyleSuggestion,
} from '../../types/ai';
import Button from '../ui/Button';
import Input from '../ui/Input';
import Slider from '../ui/Slider';
import Text from '../ui/Text';
import { TextVariants } from '../../types/typography';
import { useShallow } from 'zustand/react/shallow';
import { useSettingsStore } from '../../store/useSettingsStore';

interface AIStyleModalProps {
  isOpen: boolean;
  onClose(): void;
  targetPaths: string[];
  thumbnails: Record<string, string>;
  onApplied(): Promise<void> | void;
}

type Tab = 'profiles' | 'prompt' | 'matches' | 'interactive' | 'learn';

interface StyleApplyProgress {
  stage: 'analyzing' | 'writing' | 'thumbnails';
  current: number;
  total: number;
}

const TAG_PREVIEW_LIMIT = 6;

// The interpreter understands English and Croatian, so the examples stay in
// English and double as a hint of the vocabulary it recognises.
const PROMPT_EXAMPLES = [
  'moody teal and orange concert',
  '1950s glam rock concert portrait, Queen',
  'warm airy wedding, Portra 400',
  'cinematic neon night portrait',
  'black and white street portrait',
  'mračni koncert, tirkizno i narančasto',
];

// One-click vocabulary for the local prompt interpreter. Clicking a chip adds
// the exact English phrase it understands; clicking it again removes it.
type IngredientLabel = 'ingredientSubject' | 'ingredientMood' | 'ingredientLight' | 'ingredientFilm';

const PROMPT_INGREDIENTS: { labelKey: IngredientLabel; items: string[] }[] = [
  { labelKey: 'ingredientSubject', items: ['concert', 'portrait', 'wedding', 'street', 'landscape', 'night'] },
  { labelKey: 'ingredientMood', items: ['moody', 'airy', 'warm', 'cool', 'cinematic', 'vintage'] },
  { labelKey: 'ingredientLight', items: ['neon', 'golden hour', 'soft highlights', 'backlit', 'low-key', 'high-key'] },
  {
    labelKey: 'ingredientFilm',
    items: ['portra 400', 'fuji 400h', 'ektar 100', 'kodak gold 200', 'tri-x 400', 'cinestill 800t'],
  },
];

// Curated, internally coherent starting points. A random word salad often
// cancels itself out (high-key + low-key, sepia + black and white).
const SURPRISE_PROMPTS = [
  'moody concert, neon lights, teal and orange, cinematic',
  'warm portrait, soft highlights, Portra 400, airy',
  'golden hour wedding, warm, Fuji 400H, dreamy',
  'gritty street, black and white, high contrast, Tri-X 400',
  'night concert, low-key, cool highlights, Cinestill 800T',
  'vintage landscape, Kodak Gold 200, warm, faded',
  'dramatic portrait, backlit, warm, film grain',
  'pastel wedding, airy, soft highlights, Fuji 400H',
];

const PROMPT_HISTORY_KEY = 'rapidraw.aiStyle.promptHistory';

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const promptHasPhrase = (text: string, phrase: string) =>
  new RegExp(`(^|[^a-z0-9])${escapeRegExp(phrase)}([^a-z0-9]|$)`, 'i').test(text);

function TagChip({ label }: { label: string }) {
  return (
    <span className="inline-block rounded-full bg-bg-primary px-2 py-0.5 text-[10px] text-text-secondary border border-border-color">
      {label}
    </span>
  );
}

interface HistogramStats {
  median: number;
  shadowClip: number;
  highlightClip: number;
  mean: number;
}

/**
 * A compact histogram computed from the actual rendered preview, not from an
 * abstract profile value. It lets the user see immediately whether a generated
 * look is clipping, underexposed or overexposed before applying it.
 */
function HistogramStrip({ src }: { src: string }) {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [stats, setStats] = useState<HistogramStats | null>(null);

  useEffect(() => {
    let cancelled = false;
    const image = new Image();
    image.onload = () => {
      if (cancelled) return;
      const sample = document.createElement('canvas');
      sample.width = 128;
      sample.height = 128;
      const context = sample.getContext('2d', { willReadFrequently: true });
      if (!context) return;
      context.drawImage(image, 0, 0, sample.width, sample.height);
      const data = context.getImageData(0, 0, sample.width, sample.height).data;
      const bins = new Array<number>(64).fill(0);
      let shadow = 0;
      let highlight = 0;
      let lumaSum = 0;
      let pixels = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i] / 255;
        const g = data[i + 1] / 255;
        const b = data[i + 2] / 255;
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        bins[Math.min(63, Math.max(0, Math.round(luma * 63)))] += 1;
        if (luma <= 0.02) shadow += 1;
        if (luma >= 0.98) highlight += 1;
        lumaSum += luma;
        pixels += 1;
      }
      const total = Math.max(1, pixels);
      let cumulative = 0;
      let median = 0;
      for (let i = 0; i < bins.length; i += 1) {
        cumulative += bins[i];
        if (cumulative >= total / 2) {
          median = i / 63;
          break;
        }
      }
      const nextStats = {
        median,
        shadowClip: shadow / total,
        highlightClip: highlight / total,
        mean: lumaSum / total,
      };
      setStats(nextStats);
      drawHistogram(canvasRef.current, bins, total);
    };
    image.src = src;
    return () => {
      cancelled = true;
      image.src = '';
    };
  }, [src]);

  const warning =
    !!stats && (stats.highlightClip > 0.03 || stats.shadowClip > 0.15 || stats.median < 0.035 || stats.median > 0.85);
  const exposureLabel = !stats
    ? t('modals.aiStyle.histogramPending')
    : stats.highlightClip > 0.03
      ? t('modals.aiStyle.histogramClipping')
      : stats.shadowClip > 0.15
        ? t('modals.aiStyle.histogramShadows')
        : stats.median < 0.035
          ? t('modals.aiStyle.histogramUnder')
          : stats.median > 0.85
            ? t('modals.aiStyle.histogramOver')
            : t('modals.aiStyle.histogramOk');

  return (
    <div className="rounded-md border border-border-color bg-black/30 px-1.5 py-1">
      <canvas ref={canvasRef} width={256} height={40} className="h-7 w-full" aria-hidden="true" />
      <div className="flex items-center justify-between gap-1 text-[9px] text-text-secondary">
        <span>{stats ? `${Math.round(stats.median * 100)}%` : '—'}</span>
        <span className={warning ? 'text-amber-400' : 'text-emerald-400'}>{exposureLabel}</span>
        <span>{stats ? `H ${Math.round(stats.highlightClip * 1000) / 10}%` : ''}</span>
      </div>
    </div>
  );
}

function drawHistogram(canvas: HTMLCanvasElement | null, bins: number[], total: number) {
  if (!canvas) return;
  const context = canvas.getContext('2d');
  if (!context) return;
  const width = canvas.width;
  const height = canvas.height;
  context.clearRect(0, 0, width, height);
  const peak = Math.max(1, ...bins);
  const barWidth = width / bins.length;
  const gradient = context.createLinearGradient(0, 0, width, 0);
  gradient.addColorStop(0, 'rgba(148, 163, 184, 0.55)');
  gradient.addColorStop(0.5, 'rgba(226, 232, 240, 0.65)');
  gradient.addColorStop(1, 'rgba(148, 163, 184, 0.55)');
  context.fillStyle = gradient;
  bins.forEach((count, index) => {
    const normalized = Math.log1p(count) / Math.log1p(peak);
    const barHeight = Math.max(1, normalized * (height - 2));
    context.fillRect(index * barWidth, height - barHeight, Math.max(1, barWidth - 0.5), barHeight);
  });
  // Mark 0 %, 50 % and 100 % so the strip is readable at a glance.
  context.fillStyle = 'rgba(255,255,255,0.18)';
  context.fillRect(width / 2, 0, 1, height);
  // Recover the unused denominator so TypeScript does not complain if the
  // histogram is ever extended to percentages.
  void total;
}

const UNDO_TOAST_ID = 'ai-style-undo';

export default function AIStyleModal({ isOpen, onClose, targetPaths, thumbnails, onApplied }: AIStyleModalProps) {
  const { t } = useTranslation();
  const [isMounted, setIsMounted] = useState(false);
  const [show, setShow] = useState(false);
  const [tab, setTab] = useState<Tab>('profiles');

  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [applyProgress, setApplyProgress] = useState<StyleApplyProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [profiles, setProfiles] = useState<StyleProfile[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [intensity, setIntensity] = useState(100);

  const [matches, setMatches] = useState<StyleMatch[]>([]);
  const [minScore, setMinScore] = useState(0.12);
  const [useFallback, setUseFallback] = useState(false);
  const [suggestions, setSuggestions] = useState<StyleSuggestion[]>([]);
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [assignments, setAssignments] = useState<Record<string, string | null>>({});
  const [suggestionPreviews, setSuggestionPreviews] = useState<Record<string, string>>({});
  const [suggestionsLoading, setSuggestionsLoading] = useState(false);
  const [suggestionPreviewLoading, setSuggestionPreviewLoading] = useState(false);
  const [styleCount, setStyleCount] = useState(4);
  const [previewLightbox, setPreviewLightbox] = useState<{ src: string; title: string } | null>(null);

  const [learnName, setLearnName] = useState('');
  const [learnSubject, setLearnSubject] = useState('');
  const [derived, setDerived] = useState<StyleProfile | null>(null);
  const [renamingProfileId, setRenamingProfileId] = useState<string | null>(null);
  const [profileRename, setProfileRename] = useState('');
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [profileEditOriginal, setProfileEditOriginal] = useState<StyleProfile | null>(null);

  // Prompt-driven looks ("moody teal and orange concert, subtle grain").
  const [prompt, setPrompt] = useState('');
  const [aiStatus, setAiStatus] = useState<PromptAiStatus | null>(null);
  const [useAi, setUseAi] = useState(true);
  const [showAiSettings, setShowAiSettings] = useState(false);
  const [savingAi, setSavingAi] = useState(false);
  const [aiConfig, setAiConfig] = useState<PromptAiConfig>({
    provider: 'ollama',
    baseUrl: '',
    apiKey: '',
    model: '',
    timeoutSecs: 120,
  });
  const { appSettings, handleSettingsChange } = useSettingsStore(
    useShallow((state) => ({
      appSettings: state.appSettings,
      handleSettingsChange: state.handleSettingsChange,
    })),
  );
  const [candidates, setCandidates] = useState<StyleProfile[]>([]);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [basePreview, setBasePreview] = useState<string | null>(null);
  const [compareCandidate, setCompareCandidate] = useState<string | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  // Preview of a saved profile on the first selected photo, so a built-in or
  // learned look can be judged before it is applied (the Matches tab only
  // shows the source thumbnails).
  const [profilePreview, setProfilePreview] = useState<{ base: string | null; look: string; id: string } | null>(null);
  const [profilePreviewFailed, setProfilePreviewFailed] = useState(false);
  const [showProfileBase, setShowProfileBase] = useState(false);
  const profilePreviewRequest = useRef(0);
  const [generating, setGenerating] = useState(false);
  const [editingCandidate, setEditingCandidate] = useState<string | null>(null);
  const [savedCandidates, setSavedCandidates] = useState<string[]>([]);
  const [promptHistory, setPromptHistory] = useState<string[]>(() => {
    try {
      const stored = localStorage.getItem(PROMPT_HISTORY_KEY);
      const parsed: unknown = stored ? JSON.parse(stored) : [];
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 6)
        : [];
    } catch {
      return [];
    }
  });
  const previewRequest = useRef(0);
  const suggestionPreviewRequest = useRef(0);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const candidatesRef = useRef<HTMLDivElement>(null);

  // Blob URLs live as long as the candidate card; revoke the previous batch
  // whenever a new set of previews replaces it (and on unmount).
  useEffect(() => {
    return () => {
      Object.values(previews).forEach((url) => URL.revokeObjectURL(url));
    };
  }, [previews]);

  useEffect(() => {
    return () => {
      if (basePreview) URL.revokeObjectURL(basePreview);
    };
  }, [basePreview]);

  useEffect(() => {
    if (!profilePreview) return;
    return () => {
      URL.revokeObjectURL(profilePreview.look);
      if (profilePreview.base) URL.revokeObjectURL(profilePreview.base);
    };
  }, [profilePreview]);

  useEffect(() => {
    return () => {
      Object.values(suggestionPreviews).forEach((url) => URL.revokeObjectURL(url));
    };
  }, [suggestionPreviews]);

  // Bring the freshly generated looks into view instead of leaving the user
  // at the prompt box with the cards hidden below the fold.
  useEffect(() => {
    if (candidates.length > 0) {
      candidatesRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [candidates.length]);

  const pathCount = targetPaths.length;
  const targetKey = useMemo(() => targetPaths.join('\n'), [targetPaths]);
  const currentSuggestion = suggestions[suggestionIndex] ?? suggestions[0] ?? null;
  const currentAssignment = currentSuggestion ? (assignments[currentSuggestion.path] ?? null) : null;
  const assignedCount = useMemo(
    () => suggestions.filter((suggestion) => !!assignments[suggestion.path]).length,
    [assignments, suggestions],
  );
  const styleGroups = useMemo(() => {
    const groups = new Map<string, { profile: StyleProfile; paths: string[] }>();
    for (const suggestion of suggestions) {
      const profileId = assignments[suggestion.path];
      if (!profileId) continue;
      const profile =
        suggestion.candidates.find((candidate) => candidate.profile.id === profileId)?.profile ??
        profiles.find((candidate) => candidate.id === profileId);
      if (!profile) continue;
      const group = groups.get(profileId) ?? { profile, paths: [] };
      group.paths.push(suggestion.path);
      groups.set(profileId, group);
    }
    return [...groups.values()].sort((a, b) => a.profile.name.localeCompare(b.profile.name));
  }, [assignments, profiles, suggestions]);

  const suggestionProfiles = useMemo(
    () => currentSuggestion?.candidates.slice(0, styleCount).map((candidate) => candidate.profile) ?? [],
    [currentSuggestion, styleCount],
  );
  const suggestionKey = useMemo(() => suggestionProfiles.map((profile) => profile.id).join('|'), [suggestionProfiles]);

  useEffect(() => {
    if (isOpen) {
      setIsMounted(true);
      setApplyProgress(null);
      // With a selection, the content-aware Matches tab is the useful landing
      // page (and the natural hand-off from culling); without one, browsing
      // all saved profiles makes more sense.
      setTab(targetPaths.length > 0 ? 'matches' : 'profiles');
      const timer = setTimeout(() => setShow(true), 10);
      return () => clearTimeout(timer);
    }
    setShow(false);
    const timer = setTimeout(() => {
      setIsMounted(false);
      setTab('profiles');
      setDerived(null);
      setError(null);
      setApplyProgress(null);
    }, 300);
    return () => clearTimeout(timer);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    let disposed = false;
    const subscription = listen<StyleApplyProgress>('style-apply-progress', (event) => {
      if (!disposed) setApplyProgress(event.payload);
    });
    return () => {
      disposed = true;
      void subscription.then((unlisten) => unlisten());
    };
  }, [isOpen]);

  const refreshAiStatus = useCallback(async () => {
    try {
      const status = await invoke<PromptAiStatus>(Invokes.GetPromptAiStatus);
      setAiStatus(status);
      setUseAi(status.available);
      return status;
    } catch {
      const status: PromptAiStatus = {
        available: false,
        model: null,
        url: '',
        provider: 'ollama',
        configured: false,
        models: [],
        detail: null,
      };
      setAiStatus(status);
      setUseAi(false);
      return status;
    }
  }, []);

  // AI interpretation is optional: when a provider is available, it turns the
  // prompt into photographic tags before the local colour engine builds the
  // eight looks. Keeping the model config in the same modal makes it possible
  // to use Ollama, ChatGPT/OpenCode-compatible endpoints or Claude without
  // leaving the workflow.
  useEffect(() => {
    if (!isOpen) return;
    void refreshAiStatus();
  }, [isOpen, refreshAiStatus]);

  useEffect(() => {
    const stored = appSettings?.promptAi;
    if (!stored) return;
    setAiConfig({
      provider: stored.provider || 'ollama',
      baseUrl: stored.baseUrl ?? '',
      apiKey: stored.apiKey ?? '',
      model: stored.model ?? '',
      timeoutSecs: stored.timeoutSecs ?? 120,
    });
  }, [appSettings?.promptAi]);

  const loadMatches = useCallback(async () => {
    if (!pathCount) {
      setMatches([]);
      return;
    }
    const result = await invoke<StyleMatch[]>(Invokes.MatchStyleProfilesForPaths, {
      paths: targetPaths,
      minScore,
    });
    setMatches(result);
  }, [pathCount, targetPaths, minScore]);

  const loadSuggestions = useCallback(
    async (paths: string[], limit = styleCount) => {
      if (paths.length === 0) {
        setSuggestions([]);
        setAssignments({});
        return;
      }
      setSuggestionsLoading(true);
      setSuggestions([]);
      setSuggestionIndex(0);
      setAssignments({});
      try {
        const result = await invoke<StyleSuggestion[]>(Invokes.SuggestStyleProfilesForPaths, {
          paths,
          limit,
        });
        setSuggestions(result);
        setAssignments(
          Object.fromEntries(
            result.map((suggestion) => [suggestion.path, suggestion.candidates[0]?.profile.id ?? null]),
          ),
        );
        setSuggestionIndex(0);
      } catch (err) {
        console.error('Could not suggest style profiles:', err);
        setSuggestions([]);
      } finally {
        setSuggestionsLoading(false);
      }
    },
    [styleCount],
  );

  // Full reload: only when the modal opens or the selection changes. Deliberately
  // not tied to minScore/loadMatches so dragging the threshold slider does not
  // re-scan thousands of sidecars on every tick.
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    void (async () => {
      setLoading(true);
      setError(null);
      try {
        const list = await invoke<StyleProfile[]>(Invokes.ListStyleProfiles);
        if (cancelled) return;
        setProfiles(list);
        setSelectedId((current) => (current && list.some((p) => p.id === current) ? current : (list[0]?.id ?? null)));
        if (targetPaths.length) {
          const result = await invoke<StyleMatch[]>(Invokes.MatchStyleProfilesForPaths, {
            paths: targetPaths,
            minScore,
          });
          if (!cancelled) setMatches(result);
          await loadSuggestions(targetPaths);
        } else {
          setMatches([]);
          setSuggestions([]);
        }
      } catch (err) {
        if (!cancelled) setError(String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, targetKey]);

  const selectedProfile = profiles.find((p) => p.id === selectedId) ?? null;

  useEffect(() => {
    if (!isOpen || tab !== 'profiles' || !selectedProfile || !targetPaths[0]) {
      setProfilePreview(null);
      setProfilePreviewFailed(false);
      setShowProfileBase(false);
      return;
    }
    setShowProfileBase(false);
    const request = ++profilePreviewRequest.current;
    setProfilePreviewFailed(false);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const batch = await invoke<{ base: number[]; looks: number[][] }>(Invokes.PreviewStyleProfiles, {
            path: targetPaths[0],
            profiles: [selectedProfile],
            intensity,
          });
          if (request !== profilePreviewRequest.current) return;
          const look = batch.looks[0];
          if (!look || look.length === 0) {
            setProfilePreviewFailed(true);
            setProfilePreview(null);
            return;
          }
          const base =
            batch.base && batch.base.length > 0
              ? URL.createObjectURL(new Blob([new Uint8Array(batch.base)], { type: 'image/jpeg' }))
              : null;
          setProfilePreview({
            base,
            look: URL.createObjectURL(new Blob([new Uint8Array(look)], { type: 'image/jpeg' })),
            id: selectedProfile.id,
          });
        } catch (err) {
          if (request !== profilePreviewRequest.current) return;
          console.error('Could not render the saved profile preview:', err);
          setProfilePreviewFailed(true);
          setProfilePreview(null);
        }
      })();
    }, 350);
    return () => clearTimeout(timer);
  }, [isOpen, tab, selectedProfile, intensity, targetKey]);

  useEffect(() => {
    if (
      !isOpen ||
      (tab !== 'matches' && tab !== 'interactive') ||
      !currentSuggestion ||
      suggestionProfiles.length === 0
    ) {
      setSuggestionPreviews({});
      setSuggestionPreviewLoading(false);
      return;
    }
    setSuggestionPreviews({});
    setSuggestionPreviewLoading(true);
    const request = ++suggestionPreviewRequest.current;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const batch = await invoke<{ base: number[]; looks: number[][] }>(Invokes.PreviewStyleProfiles, {
            path: currentSuggestion.path,
            profiles: suggestionProfiles,
            intensity,
          });
          if (request !== suggestionPreviewRequest.current) return;
          const next: Record<string, string> = {};
          suggestionProfiles.forEach((profile, index) => {
            const data = batch.looks[index];
            if (data && data.length > 0) {
              next[profile.id] = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'image/jpeg' }));
            }
          });
          setSuggestionPreviews(next);
          setSuggestionPreviewLoading(false);
        } catch (err) {
          if (request !== suggestionPreviewRequest.current) return;
          console.error('Could not render the suggested style previews:', err);
          setSuggestionPreviews({});
          setSuggestionPreviewLoading(false);
        }
      })();
    }, 300);
    return () => clearTimeout(timer);
  }, [isOpen, tab, targetKey, currentSuggestion, suggestionKey, intensity, suggestionProfiles]);

  const takeSidecarSnapshot = useCallback(
    async (paths: string[] = targetPaths): Promise<SidecarSnapshot[]> => {
      try {
        return await invoke<SidecarSnapshot[]>(Invokes.SnapshotSidecars, { paths });
      } catch (err) {
        // A failed snapshot must never block the actual style application.
        console.error('Could not snapshot sidecars for undo:', err);
        return [];
      }
    },
    [targetPaths],
  );

  const restoreAfterApply = useCallback(
    async (snapshot: SidecarSnapshot[], paths: string[] = targetPaths) => {
      try {
        await invoke(Invokes.RestoreSidecars, { snapshots: snapshot });
        // The apply already regenerated the thumbnails with the look; after
        // restoring the sidecars they must be rendered again from the old edit.
        await invoke(Invokes.RegenerateThumbnails, { paths });
        toast.dismiss(UNDO_TOAST_ID);
        toast.info(t('modals.aiStyle.undone'));
        await onApplied();
      } catch (err) {
        toast.error(t('modals.aiStyle.undoFailed', { err: String(err) }));
      }
    },
    [onApplied, t, targetPaths],
  );

  const showApplied = useCallback(
    (message: string, snapshot: SidecarSnapshot[], paths: string[] = targetPaths) => {
      if (snapshot.length === 0) {
        toast.success(message);
        return;
      }
      toast.dismiss(UNDO_TOAST_ID);
      toast.success(
        <div className="flex items-center gap-3">
          <span>{message}</span>
          <button
            type="button"
            className="shrink-0 rounded bg-white/20 px-2 py-0.5 text-xs font-semibold underline transition-colors hover:bg-white/30"
            onClick={() => void restoreAfterApply(snapshot, paths)}
          >
            {t('modals.aiStyle.undo')}
          </button>
        </div>,
        {
          toastId: UNDO_TOAST_ID,
          autoClose: 10000,
          closeOnClick: false,
        },
      );
    },
    [restoreAfterApply, t, targetPaths],
  );

  const handleApplySelected = async () => {
    if (!selectedId || !pathCount) return;
    if (intensity <= 0) {
      toast.info(t('modals.aiStyle.nothingToApply'));
      return;
    }
    setBusy('apply');
    setApplyProgress({ stage: 'analyzing', current: 0, total: pathCount });
    try {
      const snapshot = await takeSidecarSnapshot();
      await invoke(Invokes.ApplyStyleProfileToPaths, {
        paths: targetPaths,
        profileId: selectedId,
        intensity,
      });
      showApplied(t('modals.aiStyle.applied', { n: pathCount }), snapshot);
      await onApplied();
      onClose();
    } catch (err) {
      toast.error(t('modals.aiStyle.applyFailed', { err: String(err) }));
    } finally {
      setBusy(null);
      setApplyProgress(null);
    }
  };

  const handleAutoApply = async () => {
    if (!pathCount) return;
    if (intensity <= 0) {
      toast.info(t('modals.aiStyle.nothingToApply'));
      return;
    }
    setBusy('auto');
    setApplyProgress({ stage: 'analyzing', current: 0, total: pathCount });
    try {
      const snapshot = await takeSidecarSnapshot();
      const summary = await invoke<AutoStyleSummary>(Invokes.AutoStylePathsWithAi, {
        paths: targetPaths,
        minScore,
        fallbackProfileId: useFallback ? selectedId : null,
        intensity,
      });
      if (summary.applied === 0) {
        // Keep the modal open: the usual cause is a folder that was never
        // tagged, and the fallback checkbox is right here.
        toast.info(t('modals.aiStyle.noneMatched'));
        return;
      }
      if (summary.skipped.length > 0) {
        showApplied(
          t('modals.aiStyle.autoAppliedPartial', {
            n: summary.applied,
            skipped: summary.skipped.length,
          }),
          snapshot,
        );
      } else {
        showApplied(t('modals.aiStyle.autoApplied', { n: summary.applied }), snapshot);
      }
      await onApplied();
      onClose();
    } catch (err) {
      toast.error(t('modals.aiStyle.applyFailed', { err: String(err) }));
    } finally {
      setBusy(null);
      setApplyProgress(null);
    }
  };

  const assignLook = (profileId: string, paths?: string[]) => {
    const targets = paths ?? (currentSuggestion ? [currentSuggestion.path] : []);
    if (targets.length === 0) return;
    setAssignments((current) => {
      const next = { ...current };
      targets.forEach((path) => {
        next[path] = profileId;
      });
      return next;
    });
  };

  const selectSuggestion = (index: number) => {
    if (index === suggestionIndex) return;
    setSuggestionIndex(index);
    setSuggestionPreviews({});
    setSuggestionPreviewLoading(true);
  };

  const toggleCurrentAssignment = () => {
    if (!currentSuggestion) return;
    if (currentAssignment) {
      setAssignments((current) => ({ ...current, [currentSuggestion.path]: null }));
      return;
    }
    const recommended = currentSuggestion.candidates[0]?.profile.id;
    if (recommended) assignLook(recommended, [currentSuggestion.path]);
  };

  const applyCurrentSuggestion = async (advance = false): Promise<boolean> => {
    if (!currentSuggestion || !currentAssignment || intensity <= 0) return false;
    const path = currentSuggestion.path;
    setBusy(`apply-current:${path}`);
    setApplyProgress({ stage: 'analyzing', current: 0, total: 1 });
    try {
      const snapshot = await takeSidecarSnapshot([path]);
      await invoke(Invokes.ApplyStyleProfileToPaths, {
        paths: [path],
        profileId: currentAssignment,
        intensity,
      });
      showApplied(t('modals.aiStyle.assignedOne', { name: path.split(/[\\/]/).pop() }), snapshot, [path]);
      await onApplied();
      if (advance) {
        if (suggestionIndex < suggestions.length - 1) {
          selectSuggestion(suggestionIndex + 1);
        } else {
          toast.info(t('modals.aiStyle.batchComplete'));
        }
      }
      return true;
    } catch (err) {
      toast.error(t('modals.aiStyle.applyFailed', { err: String(err) }));
      return false;
    } finally {
      setBusy(null);
      setApplyProgress(null);
    }
  };

  const applyAssignments = async () => {
    const assignmentsToApply: StyleAssignment[] = suggestions
      .map((suggestion) => {
        const profileId = assignments[suggestion.path];
        return profileId ? { path: suggestion.path, profileId } : null;
      })
      .filter((assignment): assignment is StyleAssignment => assignment !== null);
    if (assignmentsToApply.length === 0 || intensity <= 0) {
      toast.info(t('modals.aiStyle.nothingAssigned'));
      return;
    }
    setBusy('apply-assigned');
    setApplyProgress({ stage: 'analyzing', current: 0, total: assignmentsToApply.length });
    try {
      const paths = assignmentsToApply.map((assignment) => assignment.path);
      const snapshot = await takeSidecarSnapshot(paths);
      await invoke(Invokes.ApplyStyleAssignments, { assignments: assignmentsToApply, intensity });
      showApplied(t('modals.aiStyle.assignedApplied', { n: assignmentsToApply.length }), snapshot, paths);
      await onApplied();
      onClose();
    } catch (err) {
      toast.error(t('modals.aiStyle.applyFailed', { err: String(err) }));
    } finally {
      setBusy(null);
      setApplyProgress(null);
    }
  };

  const previewName = targetPaths[0]?.split(/[\\/]/).pop() ?? '';

  const renderCandidatePreviews = useCallback(
    async (list: StyleProfile[]) => {
      const previewPath = targetPaths[0];
      if (!previewPath || list.length === 0) {
        setPreviews({});
        setBasePreview(null);
        setPreviewFailed(!previewPath);
        return;
      }
      const request = ++previewRequest.current;
      try {
        const batch = await invoke<{ base: number[]; looks: number[][] }>(Invokes.PreviewStyleProfiles, {
          path: previewPath,
          profiles: list,
          intensity,
        });
        if (request !== previewRequest.current) return;
        setPreviewFailed(false);
        setBasePreview(
          batch.base && batch.base.length > 0
            ? URL.createObjectURL(new Blob([new Uint8Array(batch.base)], { type: 'image/jpeg' }))
            : null,
        );
        const next: Record<string, string> = {};
        list.forEach((profile, index) => {
          const data = batch.looks[index];
          if (data && data.length > 0) {
            next[profile.id] = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'image/jpeg' }));
          }
        });
        setPreviews(next);
      } catch (err) {
        if (request !== previewRequest.current) return;
        console.error('Could not render style previews:', err);
        setPreviews({});
        setBasePreview(null);
        setPreviewFailed(true);
      }
    },
    [targetPaths, intensity],
  );

  const rememberPrompt = (text: string) => {
    setPromptHistory((current) => {
      const next = [text, ...current.filter((item) => item !== text)].slice(0, 6);
      try {
        localStorage.setItem(PROMPT_HISTORY_KEY, JSON.stringify(next));
      } catch {
        // A blocked localStorage must never stop the look from being generated.
      }
      return next;
    });
  };

  const handleSaveAiConfig = async () => {
    if (!appSettings) return;
    setSavingAi(true);
    try {
      const config: PromptAiConfig = {
        provider: aiConfig.provider || 'ollama',
        baseUrl: aiConfig.baseUrl?.trim() || undefined,
        apiKey: aiConfig.apiKey?.trim() || undefined,
        model: aiConfig.model?.trim() || undefined,
        timeoutSecs: aiConfig.timeoutSecs ?? 120,
      };
      await handleSettingsChange({ ...appSettings, promptAi: config });
      setAiConfig({
        provider: config.provider,
        baseUrl: config.baseUrl ?? '',
        apiKey: config.apiKey ?? '',
        model: config.model ?? '',
        timeoutSecs: config.timeoutSecs ?? 120,
      });
      const status = await refreshAiStatus();
      if (status.available) {
        toast.success(t('modals.aiStyle.aiConfigured', { model: status.model ?? config.provider }));
      } else {
        toast.warning(status.detail || t('modals.aiStyle.aiUnavailable'));
      }
    } catch (err) {
      toast.error(t('modals.aiStyle.aiConfigFailed', { err: String(err) }));
    } finally {
      setSavingAi(false);
    }
  };

  const handleGenerateCandidates = async (textOverride?: string) => {
    const text = (textOverride ?? prompt).trim();
    if (!text) {
      toast.error(t('modals.aiStyle.promptEmpty'));
      return;
    }
    setGenerating(true);
    setEditingCandidate(null);
    setSavedCandidates([]);
    setPreviewFailed(false);
    try {
      const list = await invoke<StyleProfile[]>(Invokes.GenerateStyleCandidates, {
        prompt: text,
        useAi: useAi && (aiStatus?.available ?? false),
      });
      setCandidates(list);
      if (useAi && aiStatus?.available && !list.some((candidate) => candidate.id.startsWith('generated-ai-'))) {
        // The status probe succeeded but the expansion call did not: be honest
        // instead of silently presenting the local fallback as an AI result.
        toast.info(t('modals.aiStyle.aiFallback'));
      }
      rememberPrompt(text);
      await renderCandidatePreviews(list);
    } catch (err) {
      toast.error(t('modals.aiStyle.promptFailed', { err: String(err) }));
    } finally {
      setGenerating(false);
    }
  };

  const toggleIngredient = (phrase: string) => {
    setPrompt((current) => {
      if (promptHasPhrase(current, phrase)) {
        const without = current.replace(new RegExp(`(^|[^a-z0-9])${escapeRegExp(phrase)}(?=[^a-z0-9]|$)`, 'i'), ' ');
        return without.replace(/\s+/g, ' ').trim();
      }
      return `${current.trim()} ${phrase}`.trim();
    });
    promptRef.current?.focus();
  };

  const handleSurprise = () => {
    const text = SURPRISE_PROMPTS[Math.floor(Math.random() * SURPRISE_PROMPTS.length)];
    setPrompt(text);
    void handleGenerateCandidates(text);
  };

  const candidateNumber = (profile: StyleProfile, key: string) => {
    const value = profile.adjustments?.[key];
    return typeof value === 'number' ? value : 0;
  };

  const editCandidate = (id: string, key: string, value: number, refresh: boolean) => {
    const next = candidates.map((profile) =>
      profile.id === id ? { ...profile, adjustments: { ...profile.adjustments, [key]: value } } : profile,
    );
    setCandidates(next);
    // The saved copy no longer matches once a slider moves; require an explicit
    // Save again instead of showing a misleading check mark.
    setSavedCandidates((current) => current.filter((savedId) => savedId !== id));
    if (refresh) void renderCandidatePreviews(next);
  };

  const handleApplyCandidate = async (profile: StyleProfile) => {
    if (intensity <= 0) {
      toast.info(t('modals.aiStyle.nothingToApply'));
      return;
    }
    setBusy(`apply-candidate:${profile.id}`);
    setApplyProgress({ stage: 'analyzing', current: 0, total: pathCount });
    try {
      const snapshot = await takeSidecarSnapshot();
      await invoke(Invokes.ApplyCustomStyleProfile, {
        paths: targetPaths,
        profile,
        intensity,
      });
      showApplied(t('modals.aiStyle.applied', { n: pathCount }), snapshot);
      await onApplied();
      onClose();
    } catch (err) {
      toast.error(t('modals.aiStyle.applyFailed', { err: String(err) }));
    } finally {
      setBusy(null);
      setApplyProgress(null);
    }
  };

  const handleEditProfile = (profile: StyleProfile) => {
    setEditingProfileId(profile.id);
    setProfileEditOriginal({
      ...profile,
      adjustments: { ...profile.adjustments },
      detectTags: [...profile.detectTags],
    });
    setSelectedId(profile.id);
  };

  const editSavedProfile = (id: string, key: string, value: number) => {
    setProfiles((current) =>
      current.map((profile) =>
        profile.id === id ? { ...profile, adjustments: { ...profile.adjustments, [key]: value } } : profile,
      ),
    );
  };

  const handleSaveProfileEdits = async (profile: StyleProfile) => {
    setBusy(`save-profile:${profile.id}`);
    try {
      const list = await invoke<StyleProfile[]>(Invokes.SaveStyleProfile, { profile });
      setProfiles(list);
      setEditingProfileId(null);
      setProfileEditOriginal(null);
      toast.success(t('modals.aiStyle.saved'));
    } catch (err) {
      toast.error(t('modals.aiStyle.saveFailed', { err: String(err) }));
    } finally {
      setBusy(null);
    }
  };

  const handleCancelProfileEdits = () => {
    if (profileEditOriginal) {
      setProfiles((current) =>
        current.map((profile) => (profile.id === profileEditOriginal.id ? profileEditOriginal : profile)),
      );
    }
    setEditingProfileId(null);
    setProfileEditOriginal(null);
  };

  const handleSaveSuggestedProfile = async (profile: StyleProfile) => {
    const copy: StyleProfile = {
      ...profile,
      id: `user-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      name: `${profile.name} — my style`,
      builtIn: false,
      subject: null,
      intensity,
    };
    setBusy(`save-suggestion:${profile.id}`);
    try {
      const list = await invoke<StyleProfile[]>(Invokes.SaveStyleProfile, { profile: copy });
      setProfiles(list);
      setSelectedId(copy.id);
      toast.success(t('modals.aiStyle.saved'));
    } catch (err) {
      toast.error(t('modals.aiStyle.saveFailed', { err: String(err) }));
    } finally {
      setBusy(null);
    }
  };

  const handleRenameProfile = async (profile: StyleProfile) => {
    const name = profileRename.trim();
    if (!name) {
      toast.error(t('modals.aiStyle.learnNameRequired'));
      return;
    }
    setBusy(`rename:${profile.id}`);
    try {
      const list = await invoke<StyleProfile[]>(Invokes.SaveStyleProfile, {
        profile: { ...profile, name },
      });
      setProfiles(list);
      setRenamingProfileId(null);
      setProfileRename('');
      toast.success(t('modals.aiStyle.saved'));
    } catch (err) {
      toast.error(t('modals.aiStyle.saveFailed', { err: String(err) }));
    } finally {
      setBusy(null);
    }
  };

  const handleSaveCandidate = async (profile: StyleProfile) => {
    setBusy(`save-candidate:${profile.id}`);
    try {
      const list = await invoke<StyleProfile[]>(Invokes.SaveStyleProfile, {
        profile: { ...profile, intensity },
      });
      setProfiles(list);
      setSavedCandidates((current) => (current.includes(profile.id) ? current : [...current, profile.id]));
      toast.success(t('modals.aiStyle.saved'));
    } catch (err) {
      toast.error(t('modals.aiStyle.saveFailed', { err: String(err) }));
    } finally {
      setBusy(null);
    }
  };

  const renderPrompt = () => (
    <div className="space-y-4">
      <Text variant={TextVariants.small} className="text-text-secondary">
        {t('modals.aiStyle.promptHint')}
      </Text>

      <textarea
        ref={promptRef}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        placeholder={t('modals.aiStyle.promptPlaceholder')}
        aria-label={t('modals.aiStyle.tabPrompt')}
        maxLength={600}
        rows={3}
        className="w-full resize-none rounded-md border border-border-color bg-bg-primary px-3 py-2 text-sm text-text-primary placeholder:text-text-secondary focus:outline-none focus:border-accent"
      />

      {aiStatus && (
        <div className="space-y-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-full border border-border-color bg-bg-primary px-2 py-0.5 text-text-secondary">
              <Sparkles size={12} />
              {t('modals.aiStyle.aiAssist')}
            </span>
            {aiStatus.available ? (
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-text-secondary">
                <input
                  type="checkbox"
                  checked={useAi}
                  onChange={(event) => setUseAi(event.target.checked)}
                  className="accent-accent"
                />
                <span className="font-mono text-[10px]">{aiStatus.model}</span>
              </label>
            ) : (
              <span className="text-text-secondary">{t('modals.aiStyle.aiUnavailable')}</span>
            )}
            <span className="rounded-full border border-border-color px-2 py-0.5 text-[10px] uppercase tracking-wide text-text-secondary">
              {aiStatus.provider}
            </span>
            <button
              type="button"
              onClick={() => setShowAiSettings((current) => !current)}
              className="ml-auto inline-flex items-center gap-1 rounded-full border border-border-color bg-bg-primary px-2 py-0.5 text-text-secondary transition-colors hover:border-accent hover:text-text-primary"
            >
              <Settings size={12} />
              {t('modals.aiStyle.aiConfigure')}
            </button>
            <span className="w-full text-text-secondary/80">{t('modals.aiStyle.aiAssistHint')}</span>
          </div>

          {aiStatus.detail && (
            <div className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-300">
              {aiStatus.detail}
            </div>
          )}

          {showAiSettings && (
            <div className="rounded-lg border border-border-color bg-bg-primary/60 p-3 space-y-3">
              <div className="flex items-center gap-2">
                <Server size={14} className="text-accent" />
                <Text variant={TextVariants.label}>{t('modals.aiStyle.aiProviderTitle')}</Text>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[
                  ['ollama', t('modals.aiStyle.aiProviderOllama')],
                  ['openai', t('modals.aiStyle.aiProviderOpenai')],
                  ['anthropic', t('modals.aiStyle.aiProviderAnthropic')],
                ].map(([provider, label]) => (
                  <button
                    key={provider}
                    type="button"
                    onClick={() =>
                      setAiConfig((current) => ({
                        ...current,
                        provider,
                        model:
                          current.model ||
                          (provider === 'anthropic'
                            ? 'claude-3-5-haiku-latest'
                            : provider === 'openai'
                              ? 'gpt-4o-mini'
                              : ''),
                      }))
                    }
                    className={`rounded-full border px-2.5 py-1 text-[10px] transition-colors ${
                      aiConfig.provider === provider
                        ? 'border-accent bg-accent/15 text-text-primary'
                        : 'border-border-color bg-bg-primary text-text-secondary hover:border-accent hover:text-text-primary'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-1 gap-2">
                <Input
                  value={aiConfig.baseUrl ?? ''}
                  onChange={(event) => setAiConfig((current) => ({ ...current, baseUrl: event.target.value }))}
                  placeholder={
                    aiConfig.provider === 'anthropic'
                      ? 'https://api.anthropic.com/v1'
                      : aiConfig.provider === 'openai'
                        ? 'https://api.openai.com/v1  ·  https://openrouter.ai/api/v1  ·  http://localhost:1234/v1'
                        : 'http://127.0.0.1:11434'
                  }
                  className="h-8 font-mono text-[11px]"
                />
                <Input
                  value={aiConfig.model ?? ''}
                  onChange={(event) => setAiConfig((current) => ({ ...current, model: event.target.value }))}
                  placeholder={
                    aiConfig.provider === 'anthropic'
                      ? 'claude-3-5-haiku-latest'
                      : aiConfig.provider === 'openai'
                        ? 'gpt-4o-mini / your OpenCode model'
                        : 'auto (qwen2.5:7b recommended)'
                  }
                  className="h-8 font-mono text-[11px]"
                />
                {aiConfig.provider !== 'ollama' && (
                  <div className="relative">
                    <KeyRound
                      size={13}
                      className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-text-secondary"
                    />
                    <Input
                      type="password"
                      value={aiConfig.apiKey ?? ''}
                      onChange={(event) => setAiConfig((current) => ({ ...current, apiKey: event.target.value }))}
                      placeholder={t('modals.aiStyle.aiApiKeyPlaceholder')}
                      className="h-8 pl-7 font-mono text-[11px]"
                    />
                  </div>
                )}
              </div>

              <Text variant={TextVariants.small} className="text-text-secondary">
                {t('modals.aiStyle.aiProviderHint')}
              </Text>
              <div className="flex items-center justify-between gap-2">
                <Text variant={TextVariants.small} className="text-text-secondary/70">
                  {t('modals.aiStyle.aiLocalOnly')}
                </Text>
                <Button
                  onClick={() => void handleSaveAiConfig()}
                  disabled={savingAi}
                  className="flex items-center gap-1.5"
                  style={{ padding: '0.3rem 0.7rem', fontSize: '0.75rem' }}
                >
                  {savingAi ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                  {t('modals.aiStyle.aiSaveProvider')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {PROMPT_EXAMPLES.map((example) => (
          <button
            key={example}
            type="button"
            onClick={() => {
              setPrompt(example);
              promptRef.current?.focus();
            }}
            className="rounded-full border border-border-color bg-bg-primary px-3 py-1 text-xs text-text-secondary transition-colors hover:border-accent hover:text-text-primary"
          >
            {example}
          </button>
        ))}
      </div>

      <div className="rounded-lg border border-border-color bg-bg-primary/60 p-2 space-y-1.5">
        <Text variant={TextVariants.small} className="text-text-secondary">
          {t('modals.aiStyle.ingredients')}
        </Text>
        {PROMPT_INGREDIENTS.map((group) => (
          <div key={group.labelKey} className="flex flex-wrap items-center gap-1">
            <span className="w-16 shrink-0 text-[10px] uppercase tracking-wide text-text-secondary">
              {t(`modals.aiStyle.${group.labelKey}`)}
            </span>
            {group.items.map((item) => {
              const active = promptHasPhrase(prompt, item);
              return (
                <button
                  key={item}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleIngredient(item)}
                  className={`rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
                    active
                      ? 'border-accent bg-accent/15 text-text-primary'
                      : 'border-border-color bg-bg-primary text-text-secondary hover:border-accent hover:text-text-primary'
                  }`}
                >
                  {item}
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {promptHistory.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex items-center gap-1 text-[10px] uppercase tracking-wide text-text-secondary">
            <History size={12} />
            {t('modals.aiStyle.promptHistory')}
          </span>
          {promptHistory.map((item) => (
            <button
              key={item}
              type="button"
              title={item}
              onClick={() => {
                setPrompt(item);
                promptRef.current?.focus();
              }}
              className="max-w-[16rem] truncate rounded-full border border-border-color bg-bg-primary px-2 py-0.5 text-[10px] text-text-secondary transition-colors hover:border-accent hover:text-text-primary"
            >
              {item}
            </button>
          ))}
        </div>
      )}

      <div className="flex items-center justify-between gap-3">
        <Text variant={TextVariants.small} className="text-text-secondary">
          {t('modals.aiStyle.promptPreviewNote', { name: previewName })}
        </Text>
        <div className="flex items-center gap-2 shrink-0">
          <Button
            onClick={handleSurprise}
            disabled={generating}
            className="flex items-center gap-2 bg-surface text-text-primary border border-border-color"
            style={{ padding: '0.35rem 0.6rem', fontSize: '0.75rem' }}
          >
            <Dices size={15} />
            {t('modals.aiStyle.surprise')}
          </Button>
          <Button
            onClick={() => void handleGenerateCandidates()}
            disabled={generating || !prompt.trim()}
            className="flex items-center gap-2"
          >
            {generating ? <Loader2 size={16} className="animate-spin" /> : <Wand2 size={16} />}
            {generating ? t('modals.aiStyle.promptGenerating') : t('modals.aiStyle.promptGenerate')}
          </Button>
        </div>
      </div>

      {candidates.length > 0 && (
        <>
          <div className="rounded-lg bg-bg-primary p-3">
            <Slider
              label={t('modals.aiStyle.intensity')}
              min={0}
              max={100}
              step={1}
              value={intensity}
              defaultValue={100}
              onChange={(e) => setIntensity(Number(e.target.value))}
              onPointerUp={() => void renderCandidatePreviews(candidates)}
              fillOrigin="min"
              suffix="%"
            />
          </div>

          <div
            ref={candidatesRef}
            className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-h-[52vh] overflow-y-auto pr-1 scroll-mt-2"
          >
            {candidates.map((candidate, index) => {
              const preview = previews[candidate.id];
              const saved = savedCandidates.includes(candidate.id);
              const showingBefore = compareCandidate === candidate.id && !!basePreview;
              return (
                <div key={candidate.id} className="rounded-lg border border-border-color bg-bg-primary overflow-hidden">
                  <div className="relative aspect-square bg-black/30">
                    {preview ? (
                      <>
                        <img
                          src={showingBefore ? basePreview! : preview}
                          alt={showingBefore ? `${candidate.name} — before` : candidate.name}
                          className="w-full h-full object-contain"
                        />
                        {basePreview && (
                          <button
                            type="button"
                            onPointerDown={(event) => {
                              event.preventDefault();
                              setCompareCandidate(candidate.id);
                            }}
                            onPointerUp={() => setCompareCandidate(null)}
                            onPointerLeave={() => setCompareCandidate(null)}
                            onPointerCancel={() => setCompareCandidate(null)}
                            className="absolute bottom-2 right-2 rounded-full bg-black/70 px-2.5 py-1 text-[10px] font-medium text-white shadow-sm backdrop-blur transition-colors hover:bg-black/90"
                          >
                            {showingBefore ? t('modals.aiStyle.after') : t('modals.aiStyle.before')}
                          </button>
                        )}
                      </>
                    ) : (
                      <div className="w-full h-full flex items-center justify-center px-3 text-center text-xs text-text-secondary">
                        {previewFailed
                          ? t('modals.aiStyle.promptPreviewFailed')
                          : t('modals.aiStyle.promptPreviewPending')}
                      </div>
                    )}
                  </div>
                  {preview && (
                    <div className="px-2 pt-1">
                      <HistogramStrip src={preview} />
                    </div>
                  )}
                  <div className="p-2 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        {index === 0 && (
                          <span className="shrink-0 rounded-full bg-accent/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-accent">
                            {t('modals.aiStyle.recommended')}
                          </span>
                        )}
                        {candidate.id.startsWith('generated-ai-') && (
                          <span className="shrink-0 rounded-full border border-accent/40 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-accent">
                            AI
                          </span>
                        )}
                        <Text variant={TextVariants.label} className="truncate">
                          {candidate.name}
                        </Text>
                      </div>
                      {saved && <Check size={14} className="text-accent shrink-0" />}
                    </div>
                    {candidate.description && (
                      <Text variant={TextVariants.small} className="text-text-secondary line-clamp-2">
                        {candidate.description}
                      </Text>
                    )}
                    <div className="flex items-center gap-1.5 pt-1">
                      <Button
                        className="flex-1 flex items-center justify-center gap-1"
                        style={{ padding: '0.25rem 0.5rem', fontSize: '0.75rem' }}
                        onClick={() => void handleApplyCandidate(candidate)}
                        disabled={busy === `apply-candidate:${candidate.id}`}
                      >
                        {busy === `apply-candidate:${candidate.id}` ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <Wand2 size={13} />
                        )}
                        {t('modals.aiStyle.candidateApply')}
                      </Button>
                      <Button
                        className="flex items-center justify-center gap-1 bg-surface text-text-primary border border-border-color"
                        style={{ padding: '0.25rem 0.5rem', fontSize: '0.75rem' }}
                        onClick={() => void handleSaveCandidate(candidate)}
                        disabled={busy === `save-candidate:${candidate.id}`}
                      >
                        {busy === `save-candidate:${candidate.id}` ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <Save size={13} />
                        )}
                        {t('modals.aiStyle.candidateSave')}
                      </Button>
                      <Button
                        className="flex items-center justify-center gap-1 bg-surface text-text-primary border border-border-color"
                        style={{ padding: '0.25rem 0.5rem', fontSize: '0.75rem' }}
                        onClick={() =>
                          setEditingCandidate((current) => (current === candidate.id ? null : candidate.id))
                        }
                      >
                        <Pencil size={13} />
                        {t('modals.aiStyle.candidateEdit')}
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {editingCandidate &&
            (() => {
              const candidate = candidates.find((profile) => profile.id === editingCandidate);
              if (!candidate) return null;
              const slider = (
                key: string,
                label: string,
                min: number,
                max: number,
                step = 1,
                fillOrigin: 'min' | 'default' = 'min',
              ) => (
                <Slider
                  key={key}
                  label={label}
                  min={min}
                  max={max}
                  step={step}
                  value={candidateNumber(candidate, key)}
                  defaultValue={0}
                  onChange={(e) => editCandidate(candidate.id, key, Number(e.target.value), false)}
                  onPointerUp={() => editCandidate(candidate.id, key, candidateNumber(candidate, key), true)}
                  fillOrigin={fillOrigin}
                />
              );
              return (
                <div className="rounded-lg border border-accent p-3 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <Text variant={TextVariants.label}>{t('modals.aiStyle.candidateEditor')}</Text>
                    <button
                      className="p-1 rounded hover:bg-surface text-text-secondary"
                      onClick={() => setEditingCandidate(null)}
                      aria-label={t('modals.aiStyle.close')}
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    {/* Ranges match the generator's clamps so a Bold or
                        black-and-white candidate never opens out of range. */}
                    {slider('contrast', t('adjustments.basic.contrast'), -60, 60, 1, 'default')}
                    {slider('brightness', t('adjustments.basic.brightness'), -5, 5, 0.1, 'default')}
                    {slider('saturation', t('adjustments.color.saturation'), -100, 40, 1, 'default')}
                    {slider('temperature', t('adjustments.color.temperature'), -40, 40, 1, 'default')}
                    {slider('highlights', t('adjustments.basic.highlights'), -80, 60, 1, 'default')}
                    {slider('shadows', t('adjustments.basic.shadows'), -40, 60, 1, 'default')}
                    {slider('grainAmount', t('adjustments.effects.grain'), 0, 60)}
                    {slider('vignetteAmount', t('adjustments.effects.vignette'), -60, 0)}
                  </div>
                  <Text variant={TextVariants.small} className="text-text-secondary">
                    {t('modals.aiStyle.candidateEditHint')}
                  </Text>
                </div>
              );
            })()}
        </>
      )}
    </div>
  );

  const handleLearn = async () => {
    if (!learnName.trim()) {
      toast.error(t('modals.aiStyle.learnNameRequired'));
      return;
    }
    setBusy('learn');
    try {
      const subject = learnSubject.trim();
      // If a subject is given, mark the source images as belonging to it so the
      // learned profile can match the rest of the event later.
      if (subject) {
        try {
          await invoke(Invokes.AssignArtistToPaths, { paths: targetPaths, artist: subject });
        } catch (err) {
          toast.error(t('modals.aiStyle.assignFailed', { err: String(err) }));
        }
      }
      const profile = await invoke<StyleProfile>(Invokes.DeriveStyleProfileFromPaths, {
        paths: targetPaths,
        name: learnName.trim(),
        subject: subject || null,
      });
      setDerived(profile);
      toast.success(t('modals.aiStyle.learned'));
    } catch (err) {
      toast.error(t('modals.aiStyle.learnFailed', { err: String(err) }));
    } finally {
      setBusy(null);
    }
  };

  const handleAssignArtist = async () => {
    const artist = learnSubject.trim();
    if (!artist) {
      toast.error(t('modals.aiStyle.artistRequired'));
      return;
    }
    setBusy('assign');
    try {
      await invoke(Invokes.AssignArtistToPaths, { paths: targetPaths, artist });
      toast.success(t('modals.aiStyle.artistAssigned', { artist, n: pathCount }));
    } catch (err) {
      toast.error(t('modals.aiStyle.assignFailed', { err: String(err) }));
    } finally {
      setBusy(null);
    }
  };

  const handleSaveDerived = async () => {
    if (!derived) return;
    setBusy('save');
    try {
      const list = await invoke<StyleProfile[]>(Invokes.SaveStyleProfile, { profile: derived });
      setProfiles(list);
      setSelectedId(derived.id);
      setDerived(null);
      setLearnName('');
      setLearnSubject('');
      setTab('profiles');
      toast.success(t('modals.aiStyle.saved'));
    } catch (err) {
      toast.error(t('modals.aiStyle.saveFailed', { err: String(err) }));
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteProfile = async (profile: StyleProfile) => {
    setBusy(`delete:${profile.id}`);
    try {
      const list = await invoke<StyleProfile[]>(Invokes.DeleteStyleProfile, { id: profile.id });
      setProfiles(list);
      if (selectedId === profile.id) setSelectedId(list[0]?.id ?? null);
      toast.success(t('modals.aiStyle.deleted'));
    } catch (err) {
      toast.error(t('modals.aiStyle.deleteFailed', { err: String(err) }));
    } finally {
      setBusy(null);
    }
  };

  const renderProfiles = () => (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <Text variant={TextVariants.small} className="text-text-secondary">
          {t('modals.aiStyle.profilesHint')}
        </Text>
        <Button variant="secondary" onClick={() => setTab('learn')} className="shrink-0 flex items-center gap-2">
          <GraduationCap size={16} />
          {t('modals.aiStyle.tabLearn')}
        </Button>
      </div>

      {selectedProfile && targetPaths[0] && (
        <>
          <div className="relative mx-auto aspect-square w-full max-w-[320px] overflow-hidden rounded-lg border border-border-color bg-black">
            {profilePreview?.id === selectedProfile.id ? (
              <>
                <img
                  src={showProfileBase && profilePreview.base ? profilePreview.base : profilePreview.look}
                  alt={selectedProfile.name}
                  className="h-full w-full cursor-zoom-in object-contain"
                  onClick={() =>
                    profilePreview &&
                    setPreviewLightbox({
                      src: showProfileBase && profilePreview.base ? profilePreview.base : profilePreview.look,
                      title: selectedProfile.name,
                    })
                  }
                />
                <div className="absolute left-2 top-2 max-w-[70%] truncate rounded bg-black/60 px-2 py-1 text-[10px] text-white/80">
                  {selectedProfile.name}
                </div>
                {profilePreview.base && (
                  <button
                    type="button"
                    className="absolute bottom-2 right-2 rounded bg-black/70 px-2 py-1 text-[11px] text-white transition-colors hover:bg-black/90"
                    onPointerDown={() => setShowProfileBase(true)}
                    onPointerUp={() => setShowProfileBase(false)}
                    onPointerLeave={() => setShowProfileBase(false)}
                    onPointerCancel={() => setShowProfileBase(false)}
                  >
                    {showProfileBase ? t('modals.aiStyle.after') : t('modals.aiStyle.before')}
                  </button>
                )}
              </>
            ) : (
              <div className="flex h-20 items-center justify-center gap-2 text-xs text-text-secondary">
                {profilePreviewFailed ? (
                  t('modals.aiStyle.promptPreviewFailed')
                ) : (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t('modals.aiStyle.promptPreviewPending')}
                  </>
                )}
              </div>
            )}
          </div>
          <Text variant={TextVariants.small} className="text-center text-text-secondary">
            {t('modals.aiStyle.promptPreviewNote', { name: previewName })}
          </Text>
        </>
      )}

      <div className="space-y-2 max-h-[42vh] overflow-y-auto pr-1">
        {profiles.length === 0 && (
          <Text variant={TextVariants.small} className="text-text-secondary">
            {t('modals.aiStyle.noProfiles')}
          </Text>
        )}
        {profiles.map((profile) => {
          const active = profile.id === selectedId;
          return (
            <div
              key={profile.id}
              role="button"
              tabIndex={0}
              onClick={() => setSelectedId(profile.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') setSelectedId(profile.id);
              }}
              className={`rounded-lg border p-3 cursor-pointer transition-colors ${
                active ? 'border-accent bg-bg-primary' : 'border-border-color hover:bg-bg-primary'
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    {renamingProfileId === profile.id ? (
                      <div className="flex items-center gap-1" onClick={(event) => event.stopPropagation()}>
                        <Input
                          value={profileRename}
                          onChange={(event) => setProfileRename(event.target.value)}
                          className="h-7 w-48 text-xs"
                          autoFocus
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') void handleRenameProfile(profile);
                            if (event.key === 'Escape') setRenamingProfileId(null);
                          }}
                        />
                        <button
                          type="button"
                          className="rounded p-1 text-accent hover:bg-surface"
                          onClick={() => void handleRenameProfile(profile)}
                          disabled={busy === `rename:${profile.id}`}
                        >
                          {busy === `rename:${profile.id}` ? (
                            <Loader2 size={14} className="animate-spin" />
                          ) : (
                            <Check size={14} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="rounded p-1 text-text-secondary hover:bg-surface"
                          onClick={() => setRenamingProfileId(null)}
                        >
                          <X size={14} />
                        </button>
                      </div>
                    ) : (
                      <Text variant={TextVariants.label} className="truncate">
                        {profile.name}
                      </Text>
                    )}
                    {profile.builtIn && <TagChip label={t('modals.aiStyle.builtIn')} />}
                    {profile.subject && <TagChip label={profile.subject} />}
                    {profile.lut?.name && <TagChip label={`LUT · ${profile.lut.name}`} />}
                  </div>
                  {profile.description && (
                    <Text variant={TextVariants.small} className="text-text-secondary mt-1">
                      {profile.description}
                    </Text>
                  )}
                  {profile.detectTags.length > 0 && (
                    <div className="flex flex-wrap gap-1 mt-2">
                      {profile.detectTags.slice(0, TAG_PREVIEW_LIMIT).map((tag) => (
                        <TagChip key={tag} label={tag} />
                      ))}
                      {profile.detectTags.length > TAG_PREVIEW_LIMIT && (
                        <TagChip label={`+${profile.detectTags.length - TAG_PREVIEW_LIMIT}`} />
                      )}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {active && <Check size={18} className="text-accent" />}
                  {!profile.builtIn && (
                    <button
                      className="p-1 rounded hover:bg-surface text-text-secondary hover:text-accent transition-colors"
                      title={t('modals.aiStyle.editProfile')}
                      onClick={(event) => {
                        event.stopPropagation();
                        handleEditProfile(profile);
                      }}
                    >
                      <SlidersHorizontal size={15} />
                    </button>
                  )}
                  {!profile.builtIn && (
                    <button
                      className="p-1 rounded hover:bg-surface text-text-secondary hover:text-accent transition-colors"
                      title={t('modals.aiStyle.renameProfile')}
                      onClick={(event) => {
                        event.stopPropagation();
                        setRenamingProfileId(profile.id);
                        setProfileRename(profile.name);
                      }}
                    >
                      <Pencil size={15} />
                    </button>
                  )}
                  {!profile.builtIn && (
                    <button
                      className="p-1 rounded hover:bg-surface text-text-secondary hover:text-red-400 transition-colors"
                      title={t('modals.aiStyle.deleteProfile')}
                      disabled={busy === `delete:${profile.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteProfile(profile);
                      }}
                    >
                      {busy === `delete:${profile.id}` ? (
                        <Loader2 size={16} className="animate-spin" />
                      ) : (
                        <Trash2 size={16} />
                      )}
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {editingProfileId &&
        (() => {
          const profile = profiles.find((entry) => entry.id === editingProfileId);
          if (!profile) return null;
          const slider = (
            key: string,
            label: string,
            min: number,
            max: number,
            step = 1,
            fillOrigin: 'min' | 'default' = 'min',
          ) => (
            <Slider
              key={key}
              label={label}
              min={min}
              max={max}
              step={step}
              value={Number(profile.adjustments?.[key] ?? 0)}
              defaultValue={0}
              onChange={(event) => editSavedProfile(profile.id, key, Number(event.target.value))}
              fillOrigin={fillOrigin}
            />
          );
          return (
            <div className="rounded-lg border border-accent bg-bg-primary p-3 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <SlidersHorizontal size={15} className="text-accent" />
                  <Text variant={TextVariants.label}>{t('modals.aiStyle.profileEditor')}</Text>
                </div>
                <button
                  type="button"
                  className="rounded p-1 text-text-secondary hover:bg-surface"
                  onClick={handleCancelProfileEdits}
                  aria-label={t('modals.aiStyle.close')}
                >
                  <X size={15} />
                </button>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {slider('contrast', t('adjustments.basic.contrast'), -60, 60, 1, 'default')}
                {slider('brightness', t('adjustments.basic.brightness'), -5, 5, 0.1, 'default')}
                {slider('saturation', t('adjustments.color.saturation'), -100, 40, 1, 'default')}
                {slider('temperature', t('adjustments.color.temperature'), -40, 40, 1, 'default')}
                {slider('highlights', t('adjustments.basic.highlights'), -80, 60)}
                {slider('shadows', t('adjustments.basic.shadows'), -40, 60)}
                {slider('grainAmount', t('adjustments.effects.grain'), 0, 60)}
                {slider('vignetteAmount', t('adjustments.effects.vignette'), -60, 0)}
              </div>
              <Text variant={TextVariants.small} className="text-text-secondary">
                {t('modals.aiStyle.candidateEditHint')}
              </Text>
              <div className="flex justify-end gap-2">
                <Button variant="secondary" onClick={handleCancelProfileEdits} className="px-3 py-1.5">
                  {t('modals.aiStyle.discard')}
                </Button>
                <Button
                  onClick={() => void handleSaveProfileEdits(profile)}
                  disabled={busy === `save-profile:${profile.id}`}
                  className="flex items-center gap-1.5 px-3 py-1.5"
                >
                  {busy === `save-profile:${profile.id}` ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Save size={14} />
                  )}
                  {t('modals.aiStyle.saveProfileEdits')}
                </Button>
              </div>
            </div>
          );
        })()}

      <div className="rounded-lg bg-bg-primary p-3">
        <Slider
          label={t('modals.aiStyle.intensity')}
          min={0}
          max={100}
          step={1}
          value={intensity}
          defaultValue={100}
          onChange={(e) => setIntensity(Number(e.target.value))}
          fillOrigin="min"
          suffix="%"
        />
      </div>

      <div className="flex justify-end gap-3">
        <button
          className="px-4 py-2 rounded-md text-text-secondary hover:bg-surface transition-colors"
          onClick={onClose}
        >
          {t('modals.aiStyle.close')}
        </button>
        <Button
          onClick={handleApplySelected}
          disabled={!selectedProfile || !pathCount || busy === 'apply'}
          className="flex items-center gap-2"
        >
          {busy === 'apply' ? <Loader2 size={16} className="animate-spin" /> : <Palette size={16} />}
          {t('modals.aiStyle.applyTo', { n: pathCount })}
        </Button>
      </div>
    </div>
  );

  const renderInteractive = () => {
    if (!currentSuggestion) {
      return (
        <div className="flex items-center justify-center py-20 text-text-secondary">
          {suggestionsLoading ? <Loader2 size={22} className="animate-spin" /> : t('modals.aiStyle.noPreview')}
        </div>
      );
    }
    const currentPath = currentSuggestion.path;
    const currentStyle = styleGroups.find((group) => group.paths.includes(currentPath))?.profile;
    const largePreview = currentAssignment ? suggestionPreviews[currentAssignment] : thumbnails[currentPath];
    const fileName = currentPath.split(/[\\/]/).pop() ?? '';

    return (
      <div className="grid min-h-[62vh] grid-cols-1 gap-4 lg:grid-cols-[250px_minmax(0,1fr)]">
        <aside className="max-h-[72vh] overflow-y-auto rounded-lg border border-border-color bg-bg-primary p-2">
          <div className="mb-2 flex items-center justify-between gap-2 px-1">
            <Text variant={TextVariants.label}>{t('modals.aiStyle.assignedStyles')}</Text>
            <span className="text-[10px] text-text-secondary">{styleGroups.length}</span>
          </div>
          {styleGroups.length === 0 && (
            <Text variant={TextVariants.small} className="px-1 text-text-secondary">
              {t('modals.aiStyle.noAssignments')}
            </Text>
          )}
          <div className="space-y-2">
            {styleGroups.map((group) => (
              <div key={group.profile.id} className="rounded-md border border-border-color/70 bg-surface/60 p-1.5">
                <button
                  type="button"
                  className="mb-1 flex w-full items-center justify-between gap-2 rounded px-1 py-0.5 text-left transition-colors hover:bg-surface"
                  onClick={() => {
                    const index = suggestions.findIndex((suggestion) => suggestion.path === group.paths[0]);
                    if (index >= 0) selectSuggestion(index);
                  }}
                >
                  <span className="truncate text-[10px] font-medium text-text-primary">{group.profile.name}</span>
                  <span className="shrink-0 rounded-full bg-bg-primary px-1.5 py-0.5 text-[9px] text-text-secondary">
                    {group.paths.length}
                  </span>
                </button>
                <div className="grid grid-cols-3 gap-1">
                  {group.paths.map((path) => {
                    const index = suggestions.findIndex((suggestion) => suggestion.path === path);
                    return (
                      <button
                        key={path}
                        type="button"
                        title={path.split(/[\\/]/).pop()}
                        onClick={() => {
                          if (index >= 0) selectSuggestion(index);
                        }}
                        className={`aspect-square overflow-hidden rounded-sm border bg-black/30 ${
                          path === currentPath ? 'border-accent ring-1 ring-accent' : 'border-border-color/60'
                        }`}
                      >
                        {thumbnails[path] ? (
                          <img src={thumbnails[path]} alt="" className="h-full w-full object-cover" />
                        ) : (
                          <span className="flex h-full w-full items-center justify-center">
                            <ImageIcon size={12} />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </aside>

        <div className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Text variant={TextVariants.label} className="truncate">
              {fileName}
            </Text>
            <span className="rounded-full border border-border-color bg-bg-primary px-2 py-0.5 text-[10px] capitalize text-text-secondary">
              {currentSuggestion.scene.scene}
            </span>
            <span className="text-[10px] text-text-secondary">
              {t('modals.aiStyle.interactiveStep', {
                current: suggestionIndex + 1,
                total: suggestions.length,
              })}
            </span>
            <div className="ml-auto w-52">
              <Slider
                label={t('modals.aiStyle.styleCount')}
                min={1}
                max={16}
                step={1}
                value={styleCount}
                defaultValue={4}
                onChange={(event) => setStyleCount(Number(event.target.value))}
                onPointerUp={() => void loadSuggestions(targetPaths)}
                fillOrigin="min"
              />
            </div>
          </div>

          <div className="relative flex min-h-[45vh] items-center justify-center overflow-hidden rounded-lg border border-border-color bg-black/45">
            {largePreview ? (
              <img
                src={largePreview}
                alt={currentStyle?.name ?? fileName}
                className="max-h-[62vh] w-full cursor-zoom-in object-contain"
                onClick={() => setPreviewLightbox({ src: largePreview, title: currentStyle?.name ?? fileName })}
              />
            ) : (
              <div className="flex flex-col items-center gap-2 text-xs text-text-secondary">
                {suggestionPreviewLoading || suggestionsLoading ? (
                  <Loader2 size={24} className="animate-spin" />
                ) : (
                  <ImageIcon size={24} />
                )}
                {t('modals.aiStyle.promptPreviewPending')}
              </div>
            )}
            <div className="absolute left-2 top-2 max-w-[70%] truncate rounded bg-black/70 px-2 py-1 text-[10px] text-white">
              {currentStyle?.name ?? t('modals.aiStyle.noStyleAssigned')}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 overflow-y-auto pr-1 sm:grid-cols-4 xl:grid-cols-6 max-h-[34vh]">
            {currentSuggestion.candidates.slice(0, styleCount).map((candidate) => {
              const preview = suggestionPreviews[candidate.profile.id];
              const assigned = currentAssignment === candidate.profile.id;
              return (
                <div
                  key={candidate.profile.id}
                  className={`overflow-hidden rounded-md border bg-bg-primary ${
                    assigned ? 'border-accent ring-1 ring-accent/40' : 'border-border-color'
                  }`}
                >
                  <button
                    type="button"
                    className="relative block h-20 w-full bg-black/30"
                    onClick={() => preview && setPreviewLightbox({ src: preview, title: candidate.profile.name })}
                  >
                    {preview ? (
                      <img src={preview} alt={candidate.profile.name} className="h-full w-full object-cover" />
                    ) : (
                      <span className="flex h-full w-full items-center justify-center text-[10px] text-text-secondary">
                        {suggestionPreviewLoading ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          t('modals.aiStyle.noPreview')
                        )}
                      </span>
                    )}
                    {assigned && (
                      <span className="absolute right-1 top-1 rounded-full bg-accent p-0.5 text-bg-primary">
                        <Check size={9} />
                      </span>
                    )}
                  </button>
                  <div className="space-y-1 p-1.5">
                    <div className="truncate text-[10px] font-medium text-text-primary">{candidate.profile.name}</div>
                    <div className="flex items-center gap-1">
                      <Button
                        onClick={() => assignLook(candidate.profile.id)}
                        disabled={!!busy}
                        className="h-5 flex-1 px-1 text-[9px]"
                      >
                        {assigned ? t('modals.aiStyle.candidateAssigned') : t('modals.aiStyle.candidateAssign')}
                      </Button>
                      <button
                        type="button"
                        title={t('modals.aiStyle.saveProfile')}
                        disabled={!!busy}
                        onClick={() => void handleSaveSuggestedProfile(candidate.profile)}
                        className="rounded p-1 text-text-secondary transition-colors hover:bg-surface hover:text-accent"
                      >
                        {busy === `save-suggestion:${candidate.profile.id}` ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <Save size={11} />
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-color/60 pt-2">
            <Text variant={TextVariants.small} className="text-text-secondary">
              {t('modals.aiStyle.assignedCount', { assigned: assignedCount, total: suggestions.length })}
            </Text>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                onClick={toggleCurrentAssignment}
                disabled={!!busy}
                className="h-7 px-2 text-[10px]"
              >
                {currentAssignment ? t('modals.aiStyle.skipPhoto') : t('modals.aiStyle.includePhoto')}
              </Button>
              <Button
                onClick={() => void applyCurrentSuggestion(true)}
                disabled={!currentAssignment || !!busy || intensity <= 0}
                className="flex h-7 items-center gap-1 px-2 text-[10px]"
              >
                {busy === `apply-current:${currentPath}` ? (
                  <Loader2 size={11} className="animate-spin" />
                ) : (
                  <Play size={11} />
                )}
                {t('modals.aiStyle.applyAndNext')}
              </Button>
              <Button
                onClick={() => void applyAssignments()}
                disabled={assignedCount === 0 || !!busy || intensity <= 0}
                className="flex h-7 items-center gap-1 px-2 text-[10px]"
              >
                {busy === 'apply-assigned' ? <Loader2 size={11} className="animate-spin" /> : <Wand2 size={11} />}
                {t('modals.aiStyle.applyAssigned', { n: assignedCount })}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderSceneSuggestions = () => {
    if (!currentSuggestion) return null;
    const scene = currentSuggestion.scene;
    const sceneSubject = scene.hasPerson
      ? scene.subject === 'performer'
        ? t('modals.aiStyle.subjectPerformer')
        : scene.subject === 'group'
          ? t('modals.aiStyle.subjectGroup')
          : t('modals.aiStyle.subjectPerson')
      : scene.subject === 'wildlife'
        ? t('modals.aiStyle.subjectWildlife')
        : t('modals.aiStyle.subjectScene');
    return (
      <div className="rounded-lg border border-accent/30 bg-accent/5 p-3 space-y-2">
        <div className="flex items-center gap-2">
          <Sparkles size={14} className="text-accent" />
          <Text variant={TextVariants.label}>{t('modals.aiStyle.sceneAnalysis')}</Text>
          <span className="ml-auto text-[10px] text-text-secondary">
            {t('modals.aiStyle.sceneConfidence', { value: Math.round(scene.confidence * 100) })}
          </span>
          {suggestionsLoading && <Loader2 size={12} className="animate-spin text-text-secondary" />}
        </div>

        <div className="flex flex-wrap gap-1.5">
          <span className="rounded-full border border-border-color bg-bg-primary px-2 py-0.5 text-[10px] font-medium capitalize text-text-primary">
            {scene.scene}
          </span>
          <span className="rounded-full border border-border-color bg-bg-primary px-2 py-0.5 text-[10px] text-text-secondary">
            {sceneSubject}
          </span>
          {scene.hasPerson && (
            <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] text-emerald-300">
              {t('modals.aiStyle.personDetected')}
            </span>
          )}
        </div>

        {scene.reasons.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {scene.reasons.slice(0, 4).map((reason) => (
              <span key={reason} className="rounded bg-bg-primary px-1.5 py-0.5 text-[9px] text-text-secondary">
                {reason}
              </span>
            ))}
          </div>
        )}

        <div className="rounded-md bg-bg-primary px-2 py-1.5">
          <Slider
            label={t('modals.aiStyle.styleCount')}
            min={1}
            max={16}
            step={1}
            value={styleCount}
            defaultValue={4}
            onChange={(event) => setStyleCount(Number(event.target.value))}
            onPointerUp={() => void loadSuggestions(targetPaths)}
            fillOrigin="min"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <Text variant={TextVariants.small} className="text-text-secondary">
            {t('modals.aiStyle.suggestedLooks')}
          </Text>
          <div className="flex items-center gap-2">
            {suggestions.length > 1 && (
              <select
                value={suggestionIndex}
                onChange={(event) => selectSuggestion(Number(event.target.value))}
                aria-label={t('modals.aiStyle.suggestionPhoto')}
                className="h-6 max-w-[12rem] rounded border border-border-color bg-bg-primary px-1 text-[9px] text-text-secondary"
              >
                {suggestions.map((suggestion, index) => (
                  <option key={suggestion.path} value={index}>
                    {suggestion.path.split(/[\\/]/).pop()}
                  </option>
                ))}
              </select>
            )}
            <Text variant={TextVariants.small} className="text-text-secondary/70">
              {t('modals.aiStyle.suggestionHint')}
            </Text>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {currentSuggestion.candidates.slice(0, styleCount).map((candidate) => {
            const preview = suggestionPreviews[candidate.profile.id];
            const assigned = currentAssignment === candidate.profile.id;
            const kindLabel =
              candidate.kind === 'recommended'
                ? t('modals.aiStyle.recommended')
                : candidate.kind === 'monochrome'
                  ? t('modals.aiStyle.candidateMonochrome')
                  : candidate.kind === 'film'
                    ? t('modals.aiStyle.candidateFilm')
                    : t('modals.aiStyle.candidateColor');
            return (
              <div
                key={candidate.profile.id}
                className={`overflow-hidden rounded-md border bg-bg-primary ${
                  assigned ? 'border-accent ring-1 ring-accent/40' : 'border-border-color'
                }`}
              >
                <div className="relative h-20 bg-black/30">
                  {preview ? (
                    <img
                      src={preview}
                      alt={candidate.profile.name}
                      className="h-full w-full cursor-zoom-in object-cover"
                      onClick={() => setPreviewLightbox({ src: preview, title: candidate.profile.name })}
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center text-[10px] text-text-secondary">
                      {suggestionPreviewLoading || suggestionsLoading ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        t('modals.aiStyle.noPreview')
                      )}
                    </div>
                  )}
                  <span className="absolute left-1 top-1 rounded bg-black/70 px-1 py-0.5 text-[8px] uppercase tracking-wide text-white">
                    {kindLabel}
                  </span>
                  {assigned && (
                    <span className="absolute right-1 top-1 rounded-full bg-accent p-0.5 text-bg-primary">
                      <Check size={10} />
                    </span>
                  )}
                </div>
                <div className="space-y-1 p-1.5">
                  <div className="truncate text-[10px] font-medium text-text-primary">{candidate.profile.name}</div>
                  <div className="line-clamp-2 min-h-[22px] text-[9px] leading-tight text-text-secondary">
                    {candidate.reason}
                  </div>
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[9px] text-text-secondary">{Math.round(candidate.score * 100)}%</span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          assignLook(
                            candidate.profile.id,
                            suggestions.map((suggestion) => suggestion.path),
                          )
                        }
                        className="rounded px-1 py-0.5 text-[8px] text-text-secondary transition-colors hover:bg-surface hover:text-text-primary"
                      >
                        {t('modals.aiStyle.useForAll')}
                      </button>
                      <Button
                        onClick={() => assignLook(candidate.profile.id)}
                        disabled={!!busy}
                        className="h-5 px-1.5 text-[9px]"
                      >
                        {assigned ? t('modals.aiStyle.candidateAssigned') : t('modals.aiStyle.candidateAssign')}
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-color/60 pt-2">
          <Text variant={TextVariants.small} className="text-text-secondary">
            {t('modals.aiStyle.assignedCount', { assigned: assignedCount, total: suggestions.length })}
          </Text>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              onClick={toggleCurrentAssignment}
              disabled={!!busy}
              className="h-6 px-2 text-[9px]"
            >
              {currentAssignment ? t('modals.aiStyle.skipPhoto') : t('modals.aiStyle.includePhoto')}
            </Button>
            <Button
              variant="secondary"
              onClick={() => void applyCurrentSuggestion()}
              disabled={!currentAssignment || !!busy || intensity <= 0}
              className="flex h-6 items-center gap-1 px-2 text-[9px]"
            >
              {busy === `apply-current:${currentSuggestion.path}` ? (
                <Loader2 size={10} className="animate-spin" />
              ) : (
                <Palette size={10} />
              )}
              {t('modals.aiStyle.applyCurrentPhoto')}
            </Button>
            <Button
              onClick={() => void applyAssignments()}
              disabled={assignedCount === 0 || !!busy || intensity <= 0}
              className="flex h-6 items-center gap-1 px-2 text-[9px]"
            >
              {busy === 'apply-assigned' ? <Loader2 size={10} className="animate-spin" /> : <Wand2 size={10} />}
              {t('modals.aiStyle.applyAssigned', { n: assignedCount })}
            </Button>
          </div>
        </div>
      </div>
    );
  };

  const renderMatches = () => (
    <div className="space-y-4">
      <Text variant={TextVariants.small} className="text-text-secondary">
        {t('modals.aiStyle.matchesHint')}
      </Text>

      {renderSceneSuggestions()}

      <div className="rounded-lg bg-bg-primary p-3">
        <Slider
          label={t('modals.aiStyle.minScore')}
          min={0}
          max={60}
          step={1}
          value={Math.round(minScore * 100)}
          defaultValue={12}
          onChange={(e) => setMinScore(Number(e.target.value) / 100)}
          onPointerUp={() => void loadMatches()}
          fillOrigin="min"
          suffix="%"
        />
        <Text variant={TextVariants.small} className="mt-1 text-text-secondary">
          {t('modals.aiStyle.minScoreDesc')}
        </Text>
      </div>

      <div className="flex items-center justify-between gap-3">
        <Text variant={TextVariants.small} className="text-text-secondary">
          {t('modals.aiStyle.matchedCount', { matched: matches.length, total: pathCount })}
        </Text>
        <Button
          variant="secondary"
          onClick={() => void loadMatches()}
          disabled={loading}
          className="flex items-center gap-2"
        >
          {loading ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={16} />}
          {t('modals.aiStyle.recompute')}
        </Button>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-[38vh] overflow-y-auto pr-1">
        {matches.map((match) => {
          const matchLabel = `${Math.round(match.score * 100)}% · ${match.matchedTags.slice(0, 2).join(', ')}`;
          return (
            <div
              key={match.path}
              className="relative rounded-md overflow-hidden border border-border-color bg-bg-primary"
            >
              {thumbnails[match.path] ? (
                <img src={thumbnails[match.path]} alt="" className="w-full h-24 object-cover" />
              ) : (
                <div className="w-full h-24 flex items-center justify-center text-text-secondary text-xs">
                  {t('modals.aiStyle.noPreview')}
                </div>
              )}
              <div className="absolute bottom-0 left-0 right-0 bg-black/70 p-1">
                <div className="truncate text-[10px] text-white">{match.profileName}</div>
                <div className="truncate text-[10px] text-white/70">{matchLabel}</div>
              </div>
            </div>
          );
        })}
      </div>

      <label className="flex items-center gap-2 text-sm text-text-primary cursor-pointer">
        <input
          type="checkbox"
          checked={useFallback}
          onChange={(e) => setUseFallback(e.target.checked)}
          className="accent-current"
        />
        {t('modals.aiStyle.useFallback', { name: selectedProfile?.name ?? '—' })}
      </label>

      <div className="flex justify-end gap-3">
        <button
          className="px-4 py-2 rounded-md text-text-secondary hover:bg-surface transition-colors"
          onClick={onClose}
        >
          {t('modals.aiStyle.close')}
        </button>
        <Button onClick={handleAutoApply} disabled={!pathCount || busy === 'auto'} className="flex items-center gap-2">
          {busy === 'auto' ? <Loader2 size={16} className="animate-spin" /> : <Wand2 size={16} />}
          {t('modals.aiStyle.autoApply')}
        </Button>
      </div>
    </div>
  );

  const renderLearn = () => (
    <div className="space-y-4">
      <Text variant={TextVariants.small} className="text-text-secondary">
        {t('modals.aiStyle.learnDesc')}
      </Text>

      <div className="space-y-3">
        <Input
          value={learnName}
          onChange={(e) => setLearnName(e.target.value)}
          placeholder={t('modals.aiStyle.learnNamePlaceholder')}
        />
        <div className="flex items-center gap-2">
          <Input
            value={learnSubject}
            onChange={(e) => setLearnSubject(e.target.value)}
            placeholder={t('modals.aiStyle.learnSubjectPlaceholder')}
            className="flex-1"
          />
          <Button
            variant="secondary"
            onClick={handleAssignArtist}
            disabled={!learnSubject.trim() || !pathCount || busy === 'assign'}
            className="shrink-0 flex items-center gap-2"
          >
            {busy === 'assign' ? <Loader2 size={16} className="animate-spin" /> : <Tag size={16} />}
            {t('modals.aiStyle.assignArtist')}
          </Button>
        </div>
      </div>

      {derived && (
        <div className="rounded-lg border border-accent bg-bg-primary p-3 space-y-2">
          <div className="flex items-center gap-2">
            <Sparkles size={16} className="text-accent" />
            <Text variant={TextVariants.label}>{derived.name}</Text>
          </div>
          {derived.detectTags.length > 0 && (
            <>
              <Text variant={TextVariants.small} className="text-text-secondary">
                {t('modals.aiStyle.derivedTags')}
              </Text>
              <div className="flex flex-wrap gap-1">
                {derived.detectTags.map((tag) => (
                  <TagChip key={tag} label={tag} />
                ))}
              </div>
            </>
          )}
          <Text variant={TextVariants.small} className="text-text-secondary">
            {t('modals.aiStyle.derivedValues', {
              n: Object.keys(derived.adjustments ?? {}).length,
            })}
          </Text>
          <div className="flex justify-end gap-3 pt-1">
            <button
              className="px-3 py-1.5 rounded-md text-text-secondary hover:bg-surface transition-colors"
              onClick={() => setDerived(null)}
            >
              {t('modals.aiStyle.discard')}
            </button>
            <Button onClick={handleSaveDerived} disabled={busy === 'save'} className="flex items-center gap-2">
              {busy === 'save' ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
              {t('modals.aiStyle.saveProfile')}
            </Button>
          </div>
        </div>
      )}

      <div className="flex justify-end gap-3">
        <button
          className="px-4 py-2 rounded-md text-text-secondary hover:bg-surface transition-colors"
          onClick={onClose}
        >
          {t('modals.aiStyle.close')}
        </button>
        <Button
          onClick={handleLearn}
          disabled={!pathCount || busy === 'learn' || !learnName.trim()}
          className="flex items-center gap-2"
        >
          {busy === 'learn' ? <Loader2 size={16} className="animate-spin" /> : <GraduationCap size={16} />}
          {t('modals.aiStyle.learnButton', { n: pathCount })}
        </Button>
      </div>
    </div>
  );

  if (!isMounted) return null;

  const tabs = [
    { key: 'profiles' as Tab, label: t('modals.aiStyle.tabProfiles'), icon: <Palette size={15} /> },
    { key: 'prompt' as Tab, label: t('modals.aiStyle.tabPrompt'), icon: <Wand2 size={15} /> },
    { key: 'matches' as Tab, label: t('modals.aiStyle.tabMatches'), icon: <Sparkles size={15} /> },
    { key: 'interactive' as Tab, label: t('modals.aiStyle.tabInteractive'), icon: <Play size={15} /> },
    { key: 'learn' as Tab, label: t('modals.aiStyle.tabLearn'), icon: <GraduationCap size={15} /> },
  ];

  return (
    <div
      className={`fixed inset-0 flex items-center justify-center z-50 bg-black/30 backdrop-blur-xs transition-opacity duration-300 ease-in-out ${
        show ? 'opacity-100' : 'opacity-0'
      }`}
      onClick={onClose}
      role="dialog"
      aria-modal="true"
    >
      <div
        className={`bg-surface rounded-lg shadow-xl p-5 w-[96vw] max-w-[1600px] h-[92vh] max-h-[92vh] overflow-y-auto transform transition-all duration-300 ease-out ${
          show ? 'scale-100 opacity-100 translate-y-0' : 'scale-95 opacity-0 -translate-y-4'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-center mb-3">
          <Palette className="w-10 h-10 text-accent" />
        </div>
        <Text variant={TextVariants.title} className="mb-1 text-center">
          {t('modals.aiStyle.title')}
        </Text>
        <Text variant={TextVariants.small} className="text-center text-text-secondary mb-1">
          {t('modals.aiStyle.subtitle')}
        </Text>
        <Text variant={TextVariants.small} className="text-center text-text-secondary/70 mb-5">
          {t('modals.aiStyle.adaptHint')}
        </Text>

        {!pathCount ? (
          <div className="flex items-center justify-center gap-2 py-10 text-text-secondary">
            <AlertCircle size={18} />
            {t('modals.aiStyle.noImages')}
          </div>
        ) : error ? (
          <div className="flex items-center justify-center gap-2 py-10 text-red-400">
            <AlertCircle size={18} />
            {error}
          </div>
        ) : (
          <>
            <div className="flex items-center justify-center gap-2 mb-5">
              {tabs.map((item) => (
                <button
                  key={item.key}
                  onClick={() => setTab(item.key)}
                  className={`flex items-center gap-2 rounded-md px-3 py-1.5 text-sm transition-colors ${
                    tab === item.key
                      ? 'bg-accent text-button-text'
                      : 'text-text-secondary hover:bg-bg-primary hover:text-text-primary'
                  }`}
                >
                  {item.icon}
                  {item.label}
                </button>
              ))}
            </div>

            {busy && applyProgress && applyProgress.total > 0 && (
              <div className="mb-4 rounded-lg border border-border-color bg-bg-primary px-3 py-2">
                <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-text-secondary">
                  <span>
                    {applyProgress.stage === 'analyzing'
                      ? t('modals.aiStyle.progressAnalyzing')
                      : applyProgress.stage === 'writing'
                        ? t('modals.aiStyle.progressWriting')
                        : t('modals.aiStyle.progressThumbnails')}
                  </span>
                  <span className="font-mono">
                    {applyProgress.current}/{applyProgress.total}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-surface">
                  <div
                    className="h-full rounded-full bg-accent transition-[width] duration-200"
                    style={{
                      width: `${Math.min(100, (applyProgress.current / applyProgress.total) * 100)}%`,
                    }}
                  />
                </div>
              </div>
            )}

            {loading && tab === 'profiles' ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="w-8 h-8 text-accent animate-spin" />
              </div>
            ) : (
              <>
                {tab === 'profiles' && renderProfiles()}
                {tab === 'prompt' && renderPrompt()}
                {tab === 'matches' && renderMatches()}
                {tab === 'interactive' && renderInteractive()}
                {tab === 'learn' && renderLearn()}
              </>
            )}
          </>
        )}
      </div>

      {previewLightbox && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/90 p-6"
          onClick={(event) => {
            event.stopPropagation();
            setPreviewLightbox(null);
          }}
          role="dialog"
          aria-modal="true"
        >
          <button
            type="button"
            className="absolute right-4 top-4 rounded-full bg-black/70 p-2 text-white transition-colors hover:bg-black"
            onClick={() => setPreviewLightbox(null)}
            aria-label={t('modals.aiStyle.close')}
          >
            <X size={20} />
          </button>
          <img
            src={previewLightbox.src}
            alt={previewLightbox.title}
            className="max-h-[90vh] max-w-[95vw] object-contain"
            onClick={(event) => event.stopPropagation()}
          />
          <div className="absolute bottom-4 left-1/2 max-w-[90vw] -translate-x-1/2 truncate rounded bg-black/70 px-3 py-1 text-xs text-white">
            {previewLightbox.title}
          </div>
        </div>
      )}
    </div>
  );
}
