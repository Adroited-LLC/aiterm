import { useEffect, useMemo, useRef, useState } from "react";
import {
  DirectoryEntry, EndpointCard, MaxPrice, ModelCard, Policy, ProviderView,
  providerActivity, providerDelete, providerDirectory, providerManagementKeySet, providerModelCards,
  providerModelEndpoints, providerModels, providerPolicySet, providerRouteSet,
  providerSave, providerStartupSet, providersList, Route,
} from "../ipc";
import RoutingActivity from "./RoutingActivity";
import BrandIcon from "./BrandIcon";
import Icon from "./Icon";
import { Pin, Plus, Star, X } from "lucide-react";
import { brandForModel, brandForName, brandForUrl } from "../brand";

/** Base URLs worth not making people look up. Anything OpenAI-compatible works;
 *  these are just the ones most people are reaching for. */
const PRESETS: { name: string; base_url: string }[] = [
  { name: "OpenRouter", base_url: "https://openrouter.ai/api/v1" },
  { name: "OpenAI", base_url: "https://api.openai.com/v1" },
  { name: "xAI (Grok)", base_url: "https://api.x.ai/v1" },
  { name: "Groq", base_url: "https://api.groq.com/openai/v1" },
  { name: "Together", base_url: "https://api.together.xyz/v1" },
  { name: "Local (llama.cpp / vLLM)", base_url: "http://localhost:8080/v1" },
];

/** 200000 → "200K", 1048576 → "1M". Dash when the provider didn't say. */
const fmtCtx = (n: number | null) =>
  n == null ? "—" : n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}K`;

/** Per-token USD → "$3/M" (or "free"). Dash when the provider didn't say;
 *  "varies" for OpenRouter's −1, a router whose price is whatever it lands on. */
const fmtPrice = (p: number | null) =>
  p == null ? "—" : p < 0 ? "varies" : p === 0 ? "free" : `$${+(p * 1e6).toFixed(2)}/M`;

/** Free means the provider *said* zero — both directions, not just unknown. */
/** How the browser is set up: what is typed, filtered and sorted. Saved as
 *  the default the browser opens with, because "newest first" or "the ones I
 *  use" is a way of looking at the catalogue, not a one-off. */
export interface BrowseDefault {
  query: string;
  filter: "all" | "free" | "paid" | "starred";
  sort: SortKey;
}
export type SortKey = "name" | "newest" | "cheapest" | "used";
const BROWSE_KEY = "aiterm.modelBrowser";
const BROWSE_BLANK: BrowseDefault = { query: "", filter: "all", sort: "name" };
export function loadBrowseDefault(): BrowseDefault {
  try {
    const raw = localStorage.getItem(BROWSE_KEY);
    return raw ? { ...BROWSE_BLANK, ...JSON.parse(raw) } : BROWSE_BLANK;
  } catch {
    return BROWSE_BLANK;
  }
}
function saveBrowseDefault(d: BrowseDefault) {
  try { localStorage.setItem(BROWSE_KEY, JSON.stringify(d)); } catch { /* private mode */ }
}
const sameBrowse = (a: BrowseDefault, b: BrowseDefault) =>
  a.query.trim() === b.query.trim() && a.filter === b.filter && a.sort === b.sort;

/** A quoted price, or null: OpenRouter marks its routers' prices −1 for
 *  "depends on where it lands", and a negative number is not a cheap one. */
const quoted = (p: number | null) => (p !== null && p >= 0 ? p : null);
/** Blended $/M for ordering by price: input weighs 3:1 over output — a
 *  typical turn reads far more than it writes. Unquoted sorts last. */
const blendedPrice = (m: ModelCard) => {
  const i = quoted(m.prompt_price);
  const o = quoted(m.completion_price);
  if (i === null && o === null) return Number.POSITIVE_INFINITY;
  return ((i ?? 0) * 3 + (o ?? 0)) / 4 * 1e6;
};

const SORTS: { key: SortKey; label: string }[] = [
  { key: "name", label: "Name" },
  { key: "newest", label: "Newest" },
  { key: "cheapest", label: "Cheapest" },
  { key: "used", label: "Most used" },
];

const isFree = (m: ModelCard) =>
  m.prompt_price === 0 && (m.completion_price ?? 0) === 0;

const DAY = 86_400;

/** Epoch seconds → "today" or "N days ago". Days is the only unit worth
 *  showing here: what it dates is a directory read, and the thing it warns
 *  about — hosts added since — happens on that scale. */
const ago = (secs: number) => {
  const d = Math.floor((Date.now() / 1000 - secs) / DAY);
  return d <= 0 ? "today" : d === 1 ? "1 day ago" : `${d} days ago`;
};

/** A compiled ignore list stops describing the directory it was built from. 30
 *  days is where we say so out loud rather than let the rule look stronger
 *  than it is. */
const STALE_AFTER = 30 * DAY;

/** One ceiling field of the policy draft. Text, not a number, because it is
 *  being typed in; `bad` is the number field's own verdict on input it could
 *  not parse, which reaches us as `""` and would otherwise read as "no cap". */
type CapField = { text: string; bad: boolean };

/** The policy being edited. Saving compiles it against the live directory, so
 *  it is held here until the button is pressed rather than written per
 *  keystroke. Countries are held uppercase; the backend matches
 *  case-insensitively, so this only keeps the toggles from doubling up. */
type PolDraft = {
  countries: string[];
  unknown: boolean;
  /** Slugs blocked by name. Removable here; nothing adds to it yet. */
  providers: string[];
  prompt: CapField;
  completion: CapField;
};

const draftOf = (pol: Policy): PolDraft => ({
  // Both lists are de-duplicated on the way in: they are keys in the render,
  // and a hand-edited providers.json is under no obligation to be tidy.
  countries: [...new Set(pol.blocked_countries.map((c) => c.toUpperCase()))],
  unknown: pol.block_unknown_country,
  providers: [...new Set(pol.blocked_providers)],
  prompt: { text: pol.max_price.prompt == null ? "" : String(pol.max_price.prompt), bad: false },
  completion: {
    text: pol.max_price.completion == null ? "" : String(pol.max_price.completion),
    bad: false,
  },
});

/** A draft ceiling as a number, `undefined` for "no cap", or `"bad"` for text
 *  that is not either — which fails the save rather than silently clearing. */
const capValue = (f: CapField): number | undefined | "bad" => {
  if (f.bad) return "bad";
  const t = f.text.trim();
  if (t === "") return undefined;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : "bad";
};

/**
 * Where API model access is configured.
 *
 * Deliberately honest about its own state: nothing runs a session against these
 * yet, and the panel says so rather than implying otherwise. What it does do is
 * real — **Test** calls the provider's `/models` and reports what came back, so
 * a wrong key or a typo'd URL is caught here instead of much later.
 *
 * The key is write-only from this side. It is sent on save and never returned;
 * a saved provider shows only whether it has one and the last four characters.
 * Leaving the field blank when editing keeps the stored key, so changing a URL
 * does not mean digging the secret out again.
 */
interface Props {
  /** A provider to open the model browser on as soon as the list loads —
   *  the ＋ menu sends someone here to finish one step, and this puts that
   *  step on screen instead of a list of rows to read. Unknown ids are
   *  ignored; `null` or absent opens nothing. */
  focusProvider?: string | null;
}

export default function ModelAccess({ focusProvider }: Props) {
  const [providers, setProviders] = useState<ProviderView[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Per-provider Test result: the models found, or why not. */
  const [tested, setTested] = useState<Record<string, string>>({});
  const [confirmDel, setConfirmDel] = useState<string | null>(null);

  // The model browser: which provider it is open on, the cards each provider
  // returned (kept per id, so reopening is instant), and the view state.
  const [browsing, setBrowsing] = useState<string | null>(null);
  const [cards, setCards] = useState<Record<string, ModelCard[]>>({});
  const [browseErr, setBrowseErr] = useState<string | null>(null);
  const browseDefault = useRef(loadBrowseDefault());
  const [query, setQuery] = useState(browseDefault.current.query);
  const [sort, setSort] = useState<SortKey>(browseDefault.current.sort);
  /** Bumped when the default is saved, so the pin re-reads it. */
  const [defaultGen, setDefaultGen] = useState(0);
  /** Requests per model from the account's activity — the "most used" order.
   *  Fetched the first time that order is asked for; null until then, an
   *  empty map when the account cannot say (no management key). */
  const [usedBy, setUsedBy] = useState<Map<string, number> | null>(null);
  const [usedErr, setUsedErr] = useState<string | null>(null);
  const [filter, setFilter] = useState<BrowseDefault["filter"]>(browseDefault.current.filter);

  const [picked, setPicked] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  /** Providers that have answered a real request this session — the green
   *  dot. Either button proves it; Test and Models hit the same endpoint. */
  const [healthy, setHealthy] = useState<Record<string, boolean>>({});

  // Who hosts each model, kept per model id: the card follows arrow-key
  // selection through 400 rows, and fetching on selection would be one request
  // per keystroke. So it is fetched when the section is opened, and cached.
  const [endpoints, setEndpoints] = useState<Record<string, EndpointCard[]>>({});
  const [epOpen, setEpOpen] = useState<string | null>(null);
  /** Scoped to a model, so an error on one card does not follow the selection
   *  onto the next one. */
  const [epErr, setEpErr] = useState<{ model: string; msg: string } | null>(null);
  /** The ceiling field being typed in, as text. One at a time, keyed
   *  `<model>:<side>`, so the stored value shows everywhere else and a
   *  half-typed number is never sent. `bad` carries the number field's own
   *  verdict on the text it could not parse, which reaches us as `""` and
   *  would otherwise read as a deliberate clear. */
  const [cap, setCap] = useState<{ key: string; text: string; bad: boolean } | null>(null);

  // The account-wide policy. It is one section per provider, so all of this is
  // cleared when the browser moves — see `browse`.
  const [polOpen, setPolOpen] = useState(false);
  /** Every host OpenRouter knows, fetched when the section is opened. It is
   *  where the country toggles and the unknown-country count come from. */
  const [dir, setDir] = useState<DirectoryEntry[] | null>(null);
  const [draft, setDraft] = useState<PolDraft | null>(null);
  /** The slug being typed into the block field. Held apart from the draft: it
   *  is not part of the policy until Block puts it there. */
  const [blockSlug, setBlockSlug] = useState("");
  const [polErr, setPolErr] = useState<string | null>(null);
  const [polBusy, setPolBusy] = useState(false);

  // What actually ran. Its own section, next to the policy it reports against:
  // one says what will happen, the other what already did.
  const [actOpen, setActOpen] = useState(false);
  /** Which face of the open provider is showing. Models is the catalogue;
   *  Routing and Activity are OpenRouter's account-wide rules and record —
   *  three things, three tabs, rather than three stacked boxes. */
  const [mbTab, setMbTab] = useState<"models" | "routing" | "activity">("models");
  /** The add-provider form, folded until asked for once one provider exists. */
  const [addOpen, setAddOpen] = useState(false);
  /** The management key being typed in. `/activity` is the only endpoint that
   *  refuses an inference key, so this is the only place that asks for one. */
  const [mgmtKey, setMgmtKey] = useState("");
  const [mgmtBusy, setMgmtBusy] = useState(false);
  const [mgmtErr, setMgmtErr] = useState<string | null>(null);
  /** The newest provider list, including one a route write has just returned
   *  but React has not re-rendered from yet. */
  const provsRef = useRef<ProviderView[] | null>(null);
  /** The provider the browser is open on *now*. A request that is in flight
   *  captured the one it was sent for; the two differ when the user switches
   *  providers before it lands, and the model-keyed caches below are cleared
   *  on that switch — so a late row must be dropped, not written. */
  const browsingRef = useRef<string | null>(null);
  /** One tick per policy save, and one per move of the model browser. A save
   *  captures it before its first await and tests it after each one: a newer
   *  save, or any move of the browser, makes the captured value stale and the
   *  settling save writes nothing. It is stronger than comparing the provider
   *  id, which reads equal again when the user leaves a provider and comes
   *  back — so `savePolicy` gates on this alone. */
  const polGen = useRef(0);
  /** Route writes run one at a time — see `applyRoute`. */
  const routeQ = useRef<Promise<void>>(Promise.resolve());

  const browse = async (p: ProviderView) => {
    // Every move of the browser, fold included, retires the saves in flight:
    // the policy section they write into belongs to the provider being left.
    polGen.current += 1;
    if (browsing === p.id) {
      setBrowsing(null); // second click folds it away
      browsingRef.current = null;
      return;
    }
    setBrowsing(p.id);
    browsingRef.current = p.id;   // in flight already; the effect is too late
    setBrowseErr(null);
    setPicked(null);
    // Endpoints are keyed by model id alone, so a second OpenRouter account
    // would otherwise be shown the first one's rows.
    setEndpoints({}); setEpOpen(null); setEpErr(null); setCap(null);
    // Likewise the policy: the draft, the directory and the section's own
    // open/closed state all belong to the provider being left. `polBusy` is
    // among them — a save still settling on the provider we are leaving must
    // not leave this one's Save button reading "Saving…", and the tick above
    // stops that save from clearing the flag a later save has set.
    setPolOpen(false); setDir(null); setDraft(null); setPolErr(null); setPolBusy(false);
    setBlockSlug("");
    // And the activity section: the record is per account, and a half-typed
    // management key belongs to the provider it was being typed for.
    setActOpen(false); setMgmtKey(""); setMgmtErr(null); setMgmtBusy(false);
    if (!cards[p.id]) {
      try {
        const list = await providerModelCards(p.id);
        setCards((c) => ({ ...c, [p.id]: list }));
        setHealthy((h) => ({ ...h, [p.id]: true }));
      } catch (e) {
        setBrowseErr(String(e));
        setHealthy((h) => ({ ...h, [p.id]: false }));
      }
    }
  };

  /** The provider whose models are open, as currently saved. */
  const browsingProv = providers?.find((x) => x.id === browsing);

  const toggleStartup = async (modelId: string) => {
    if (!browsingProv) return;
    const cur = browsingProv.startup_models;
    const next = cur.includes(modelId)
      ? cur.filter((m) => m !== modelId)
      : [...cur, modelId];
    try {
      setProviders(await providerStartupSet(browsingProv.id, next));
    } catch (e) {
      setBrowseErr(String(e));
    }
  };

  /** Routing is an OpenRouter feature, and the backend refuses it on anything
   *  else — the same test, so the section is not offered where it would fail. */
  const isOpenRouter = !!browsingProv?.base_url.includes("openrouter.ai");

  const openEndpoints = async (modelId: string) => {
    if (epOpen === modelId) { setEpOpen(null); return; }
    setEpOpen(modelId); setEpErr(null);
    if (!endpoints[modelId] && browsingProv) {
      const provId = browsingProv.id;
      try {
        const rows = await providerModelEndpoints(provId, modelId);
        if (browsingRef.current !== provId) return;   // switched away mid-flight
        setEndpoints((e) => ({ ...e, [modelId]: rows }));
      } catch (e) {
        if (browsingRef.current !== provId) return;
        setEpErr({ model: modelId, msg: String(e) });
      }
    }
  };

  /**
   * Store one model's route, built from the freshest copy of it.
   *
   * Every write carries the fields it is not changing forward, so a pin and a
   * ceiling committed inside one round trip would have the second undo the
   * first. Two guards: the writes run one at a time, and each one reads the
   * route it is amending from the list the previous write returned rather than
   * from the render that scheduled it.
   */
  const applyRoute = (
    modelId: string,
    build: (cur: Route | undefined) => Route | undefined,
    refreshEndpoints = false,
  ) => {
    const provId = browsing;
    if (!provId) return routeQ.current;
    setEpErr(null);
    // Whether the rows are on screen is the caller's question, not the
    // queue's: it is what the user is looking at as they act.
    const showing = !!endpoints[modelId];
    routeQ.current = routeQ.current.then(async () => {
      const prov = provsRef.current?.find((x) => x.id === provId);
      if (!prov) return;
      try {
        const route = build(prov.routes[modelId]);
        if (!route) return;
        const list = await providerRouteSet(provId, modelId, route);
        provsRef.current = list;
        setProviders(list);
        // A new ceiling can change which endpoints are excluded.
        if (refreshEndpoints && showing) {
          const rows = await providerModelEndpoints(provId, modelId);
          if (browsingRef.current !== provId) return;   // switched away mid-flight
          setEndpoints((e) => ({ ...e, [modelId]: rows }));
        }
      } catch (e) {
        if (browsingRef.current !== provId) return;
        setEpErr({ model: modelId, msg: String(e) });
      }
    });
    return routeQ.current;
  };

  const pin = (modelId: string, slug: string | null) =>
    applyRoute(modelId, (cur) => {
      const order = cur?.order ?? [];
      if (slug !== null && (!slug || order.includes(slug) || order.length >= 2)) {
        return undefined;
      }
      return {
        order: slug === null ? [] : [...order, slug],
        allow_fallbacks: false,
        max_price: cur?.max_price ?? {},
      };
    });

  const capKey = (modelId: string, side: keyof MaxPrice) => `${modelId}:${side}`;

  /** The saved ceiling as field text. */
  const capStored = (modelId: string, side: keyof MaxPrice) => {
    const v = browsingProv?.routes[modelId]?.max_price[side];
    return v == null ? "" : String(v);
  };

  /** What the field shows: the draft while it is being typed in, the stored
   *  ceiling otherwise. */
  const capText = (modelId: string, side: keyof MaxPrice) => {
    const k = capKey(modelId, side);
    if (cap?.key === k) return cap.text;
    return capStored(modelId, side);
  };

  /** What an empty field would fall back to. A per-model ceiling *replaces*
   *  the account one rather than merging, so once this model sets either side
   *  the other side inherits nothing. */
  const capHint = (modelId: string, side: keyof MaxPrice) => {
    const own = browsingProv?.routes[modelId]?.max_price;
    if (own && (own.prompt != null || own.completion != null)) return "no cap";
    const acct = browsingProv?.policy.max_price[side];
    return acct == null ? "no cap" : String(acct);
  };

  /** Blur or Enter, never per keystroke: each commit is a write to disk. */
  const commitCap = async (modelId: string, side: keyof MaxPrice, el?: HTMLInputElement) => {
    const k = capKey(modelId, side);
    if (cap?.key !== k) return;             // nothing was typed here
    const text = cap.text.trim();
    const bad = cap.bad;
    setCap(null);
    if (!browsingProv) return;
    // Garbage reverts to what is stored rather than clearing it. A number
    // field hands us `""` for text it cannot parse, so only `badInput` tells
    // `1e` from a field the user emptied on purpose. Clearing the draft does
    // not put the stored text back on screen either — the bound value was
    // `""` before and after, so React writes nothing — hence the box itself.
    if (bad) { if (el) el.value = capStored(modelId, side); return; }
    const n = text === "" ? undefined : Number(text);
    if (n !== undefined && (!Number.isFinite(n) || n < 0)) return;
    // Every good commit writes, even one that matches what is on screen. What
    // it would be compared against is not settled until the write queued ahead
    // of it lands, so a "no change" test here can only read a stale route —
    // and retyping the old value inside one round trip would then keep the
    // newer one. The last commit must win; a redundant write is the price.
    await applyRoute(modelId, (cur) => {
      const max_price: MaxPrice = { ...(cur?.max_price ?? {}) };
      if (n === undefined) delete max_price[side]; else max_price[side] = n;
      return { order: cur?.order ?? [], allow_fallbacks: false, max_price };
    }, true);
  };

  /**
   * Open the policy section, seeding the draft and fetching the directory.
   *
   * The draft survives a fold — collapsing the section is not a decision to
   * throw away what was typed into it — so it is seeded only when there is
   * none. Switching provider clears it, which is a different thing.
   */
  const openPolicy = async () => {
    if (polOpen) { setPolOpen(false); return; }
    const p = browsingProv;
    if (!p) return;
    setPolOpen(true);
    setPolErr(null);
    if (!draft) setDraft(draftOf(p.policy));
    if (!dir) {
      const provId = p.id;
      try {
        const rows = await providerDirectory(provId);
        if (browsingRef.current !== provId) return;   // switched away mid-flight
        setDir(rows);
      } catch (e) {
        if (browsingRef.current !== provId) return;
        setPolErr(String(e));
      }
    }
  };

  const editDraft = (f: (d: PolDraft) => PolDraft) => setDraft((d) => (d ? f(d) : d));

  /** Block one host by name. Slugs are lowercase in the directory and a
   *  repeat would be a second chip removing the first, so the field is
   *  trimmed, lowercased and checked against what is already listed. */
  const addBlocked = () => {
    const s = blockSlug.trim().toLowerCase();
    if (!s) return;
    editDraft((d) => (d.providers.includes(s)
      ? d
      : { ...d, providers: [...d.providers, s] }));
    setBlockSlug("");
  };

  const toggleCountry = (c: string) =>
    editDraft((d) => ({
      ...d,
      countries: d.countries.includes(c)
        ? d.countries.filter((x) => x !== c)
        : [...d.countries, c],
    }));

  /**
   * Compile and store the policy.
   *
   * `resolved_ignore` and `resolved_at` are sent empty: the backend recomputes
   * both against the directory it reads at save time, and a directory that
   * will not load fails the save rather than storing a rule that blocks
   * nothing.
   */
  const savePolicy = async () => {
    const p = browsingProv;
    if (!p || !draft || polBusy) return;
    // Claim a tick before anything else. Two clicks in one tick both read
    // `polBusy` false, and a fold-then-reopen resets it while the first save
    // is still in flight — in both the second save now retires the first.
    const myGen = (polGen.current += 1);
    const prompt = capValue(draft.prompt);
    const completion = capValue(draft.completion);
    if (prompt === "bad" || completion === "bad") {
      setPolErr("A ceiling must be a number of dollars per million tokens, or blank for none.");
      return;
    }
    const max_price: MaxPrice = {};
    if (prompt !== undefined) max_price.prompt = prompt;
    if (completion !== undefined) max_price.completion = completion;
    setPolBusy(true); setPolErr(null);
    const provId = p.id;
    try {
      const list = await providerPolicySet(provId, {
        blocked_countries: draft.countries,
        block_unknown_country: draft.unknown,
        blocked_providers: draft.providers,
        max_price,
        resolved_ignore: {},
        resolved_at: 0,
      });
      // The provider list is whole-account state, not the browser's view of
      // one provider, so it is stored whichever provider is on screen — the
      // same as `applyRoute`. Everything below it is view state, and guarded.
      provsRef.current = list;
      setProviders(list);
      // Every endpoint row carries `excluded`, computed from the stored
      // policy — so the cached rows now describe the rule that was just
      // replaced. Drop them, and re-fetch the one set that is on screen,
      // because nothing else would.
      const open = epOpen;
      // The map is keyed by model id alone, so once the browser has moved on
      // it holds the *other* provider's rows — which this policy did not
      // touch. Wiping them there would blank a list that is on screen.
      if (polGen.current !== myGen) return;
      setEndpoints({});
      if (open) {
        try {
          const rows = await providerModelEndpoints(provId, open);
          // Merged, not assigned: another section opened while this was in
          // flight has already written its rows, and replacing the map would
          // strand it on "Asking the provider…" with no request left to land.
          if (polGen.current === myGen) setEndpoints((e) => ({ ...e, [open]: rows }));
        } catch (e) {
          if (polGen.current === myGen) setEpErr({ model: open, msg: String(e) });
        }
      }
    } catch (e) {
      // Errors are shown inside the policy section, which now belongs to
      // another provider — a failed save on the one we left must not print
      // there.
      if (polGen.current === myGen) setPolErr(String(e));
    } finally {
      // Gated like the rest, and for two reasons: `browse` already cleared
      // this flag for the provider now on screen, and a save that started
      // after this one owns the flag now. Clearing it from here would free the
      // Save button while another save is still in flight. Folding the browser
      // away leaves the flag set, which is harmless — the section is not
      // rendered, and reopening the provider runs the reset in `browse`.
      if (polGen.current === myGen) setPolBusy(false);
    }
  };

  /**
   * Store or clear the management key `/activity` wants.
   *
   * Blank is not "keep the stored one" here, unlike the provider form: Save is
   * disabled on an empty field and Forget sends the empty string on purpose,
   * so neither action can happen by way of the other.
   *
   * Guarded on the provider it was sent for, like every other write in this
   * panel — the field and its error line belong to one provider's section.
   */
  const saveMgmtKey = async (key: string) => {
    const p = browsingProv;
    if (!p || mgmtBusy) return;
    const provId = p.id;
    setMgmtBusy(true); setMgmtErr(null);
    try {
      // Whole-account state, so it is stored whichever provider is on screen —
      // the same as `applyRoute` and `savePolicy`.
      const list = await providerManagementKeySet(provId, key);
      provsRef.current = list;
      setProviders(list);
      if (browsingRef.current === provId) setMgmtKey("");
    } catch (e) {
      if (browsingRef.current === provId) setMgmtErr(String(e));
    } finally {
      if (browsingRef.current === provId) setMgmtBusy(false);
    }
  };

  const pol = browsingProv?.policy;
  const ignored = pol ? Object.keys(pol.resolved_ignore).length : 0;
  const stale = !!pol && pol.resolved_at > 0
    && Date.now() / 1000 - pol.resolved_at > STALE_AFTER;

  /** The countries a rule can name: every one the directory mentions, plus any
   *  already blocked — a host leaving the directory must not quietly take the
   *  toggle for its country with it. CN leads because it is the one this was
   *  built for, and it is offered even if the directory somehow omits it. */
  const countries = (() => {
    const set = new Set<string>(["CN"]);
    for (const e of dir ?? []) {
      if (e.headquarters) set.add(e.headquarters.toUpperCase());
      for (const c of e.datacenters) set.add(c.toUpperCase());
    }
    for (const c of draft?.countries ?? []) set.add(c);
    return ["CN", ...[...set].filter((c) => c !== "CN").sort()];
  })();

  /** How many hosts name this country at all — headquarters or a datacenter,
   *  which is exactly what the compile matches on. */
  const countryCount = (c: string) =>
    (dir ?? []).filter(
      (e) => e.headquarters?.toUpperCase() === c
        || e.datacenters.some((d) => d.toUpperCase() === c),
    ).length;

  /** Hosts that report no country at all — neither headquarters nor a single
   *  datacenter. Too large a share to decide silently in either direction,
   *  hence its own checkbox with the count beside it. */
  const unknownCount = (dir ?? []).filter(
    (e) => !e.headquarters && e.datacenters.length === 0,
  ).length;

  /** Rows drawn so far. A catalogue of 400 is 400 buttons; drawn a page at a
   *  time it opens instantly and "show more" is one click for the rare scroll
   *  past the hundredth. Back to one page whenever the view changes. */
  const PAGE = 100;
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => { setLimit(PAGE); }, [query, filter, sort, browsing]);

  const all = browsing ? cards[browsing] : undefined;
  const q = query.trim().toLowerCase();
  const starred = browsingProv?.startup_models ?? [];
  const filtered = (all ?? []).filter(
    (m) =>
      (!q || m.id.toLowerCase().includes(q) || (m.name ?? "").toLowerCase().includes(q)) &&
      (filter === "all" ||
        (filter === "starred" ? starred.includes(m.id) : (filter === "free") === isFree(m))),
  );
  const byName = (a: ModelCard, b: ModelCard) => (a.name ?? a.id).localeCompare(b.name ?? b.id);
  const shown = [...filtered].sort((a, b) => {
    switch (sort) {
      case "newest": return (b.created ?? 0) - (a.created ?? 0) || byName(a, b);
      case "cheapest": return blendedPrice(a) - blendedPrice(b) || byName(a, b);
      case "used": return (usedBy?.get(b.id) ?? 0) - (usedBy?.get(a.id) ?? 0) || byName(a, b);
      default: return byName(a, b);
    }
  });
  const current: BrowseDefault = { query, filter, sort };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const isDefault = useMemo(() => sameBrowse(current, loadBrowseDefault()), [query, filter, sort, defaultGen]);
  const pinDefault = () => {
    saveBrowseDefault(current);
    browseDefault.current = current;
    setDefaultGen((g) => g + 1);
  };
  const resetToDefault = () => {
    const d = loadBrowseDefault();
    setQuery(d.query); setFilter(d.filter); setSort(d.sort);
  };

  // "Most used" needs the account's activity, which needs the management
  // key. Asked for once per provider, when that order is first chosen.
  useEffect(() => {
    if (sort !== "used" || !browsing || usedBy !== null) return;
    providerActivity(browsing).then((rows) => {
      const m = new Map<string, number>();
      for (const r of rows) m.set(r.model, (m.get(r.model) ?? 0) + r.requests);
      setUsedBy(m);
      setUsedErr(null);
    }).catch((e) => {
      setUsedBy(new Map());
      setUsedErr(String(e));
    });
  }, [sort, browsing, usedBy]);
  useEffect(() => { setUsedBy(null); setUsedErr(null); }, [browsing]);
  // The card follows the pick, or the first match — so it always shows
  // something while there is anything to show.
  const sel = shown.find((m) => m.id === picked) ?? shown[0];
  const [primary, ...fallbacks] = (sel && browsingProv?.routes[sel.id]?.order) ?? [];

  const copyId = (id: string) => {
    navigator.clipboard?.writeText(id);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const refresh = () => providersList().then(setProviders).catch(() => setProviders([]));
  useEffect(() => { refresh(); }, []);
  // Once, on the first list that has it: `browse` fetches the catalog, which
  // is the same request Test makes, so the key is proven and the shortlist is
  // one click away in a single move. Every later refresh is left alone — the
  // user may have folded the browser on purpose.
  const focused = useRef(false);
  useEffect(() => {
    if (focused.current || !providers || providers.length === 0) return;
    // The one asked for, else the first: the page opens with a catalogue
    // showing. With it folded, everything below the provider rows is a
    // button, and the page reads as having nothing in it.
    const p = (focusProvider && providers.find((x) => x.id === focusProvider)) || providers[0];
    focused.current = true;
    browse(p);
  }, [providers, focusProvider]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { provsRef.current = providers; }, [providers]);
  useEffect(() => { browsingRef.current = browsing; }, [browsing]);

  const reset = () => {
    setEditing(null); setName(""); setBaseUrl(""); setApiKey(""); setError(null);
  };

  const submit = async () => {
    setBusy(true); setError(null);
    try {
      setProviders(await providerSave(editing, name, baseUrl, apiKey));
      reset();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const test = async (p: ProviderView) => {
    setTested((t) => ({ ...t, [p.id]: "Asking…" }));
    try {
      const models = await providerModels(p.id);
      // The count is the useful part; a couple of names make it obvious you
      // reached the provider you meant rather than some other one.
      setTested((t) => ({
        ...t,
        [p.id]: `${models.length} models — ${models.slice(0, 3).join(", ")}${models.length > 3 ? "…" : ""}`,
      }));
      setHealthy((h) => ({ ...h, [p.id]: true }));
    } catch (e) {
      setTested((t) => ({ ...t, [p.id]: String(e) }));
      setHealthy((h) => ({ ...h, [p.id]: false }));
    }
  };

  const edit = (p: ProviderView) => {
    setEditing(p.id);
    setName(p.name);
    setBaseUrl(p.base_url);
    setApiKey("");            // never prefilled — it is not readable
    setError(null);
  };

  /** One form for both add and edit: rendered under the row being edited,
   *  or at the foot of the list for a new provider. */
  const providerForm = (
      <div className="prov-form">
        <div className="set-label">{editing ? `Edit ${name}` : "Add a provider"}</div>
        {!editing && (
          <div className="set-hint">
            Connect an OpenAI-compatible provider. Your API key is saved privately on this computer.
          </div>
        )}
        {!editing && (
          <div className="prov-presets">
            {PRESETS.map((s) => (
              <button
                key={s.name}
                className="prov-preset"
                onClick={() => { setName(s.name); setBaseUrl(s.base_url); }}
              >
                <BrandIcon name={brandForUrl(s.base_url) ?? brandForName(s.name)} size={13} className="inline" />
                {s.name}
              </button>
            ))}
          </div>
        )}
        <div className="prov-fields">
          <label className="prov-field">
            Provider name
            <input className="set-input" placeholder="e.g. OpenRouter"
              value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="prov-field">
            Base URL
            <input className="set-input" placeholder="https://openrouter.ai/api/v1"
              value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
          </label>
          <label className="prov-field prov-field-key">
            API key
            <input className="set-input" type="password" autoComplete="off"
              placeholder={editing ? "Leave blank to keep the saved key" : "Enter your API key"}
              value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
          </label>
        </div>
        {error && <div className="set-notice">{error}</div>}
        <div className="prov-form-acts">
          <button className="set-done" disabled={busy} onClick={submit}>
            {busy ? "Saving…" : editing ? "Save changes" : "Add provider"}
          </button>
          <button className="act-btn" onClick={() => { reset(); setAddOpen(false); }}>Cancel</button>
        </div>
      </div>
  );

  return (
    <div className="set-section model-access">
      {/* Two things live here and the page says which is which: the
          providers (accounts — a key and a URL), and for one of them at a
          time, its catalogue. */}
      <div className="ma-head">
        <span className="set-label">Providers</span>
        <span className="set-hint">
          Where API models come from. <b>Test</b> proves a key works; <b>Browse</b> opens
          the catalogue, where starring a model puts it in the ＋ menu.
        </span>
      </div>

      {providers === null ? (
        <div className="set-hint">Loading…</div>
      ) : (
        <div className="prov-list">
          {providers.map((p) => (
            <div key={p.id} className="prov-row">
              <div className="prov-text">
                <div className="prov-name">
                  {healthy[p.id] && (
                    <span className="prov-dot" title="Answered a model list this session" />
                  )}
                  <BrandIcon name={brandForUrl(p.base_url) ?? brandForName(p.name)} size={14} className="inline" />
                  {p.name}
                  <span className="prov-key">
                    {p.has_key ? (p.key_hint ? `key …${p.key_hint}` : "key saved") : "no key"}
                  </span>
                </div>
                <div className="prov-url">{p.base_url}</div>
                {tested[p.id] && <div className="prov-test">{tested[p.id]}</div>}
                {/* The step that is missing, said on the row it is missing
                    from. A provider is not in the ＋ menu until both are
                    done, and nothing else on this screen says so. */}
                {!p.has_key && (
                  <div className="prov-todo">No key yet — Edit to add one.</div>
                )}
                {p.has_key && p.startup_models.length === 0 && (
                  <div className="prov-todo">
                    Not in the ＋ menu yet — open Models and ★ the ones to offer.
                  </div>
                )}
              </div>
              <div className="prov-acts">
                <button
                  className={"act-btn" + (browsing === p.id ? " on" : "")}
                  title="Open its catalogue"
                  onClick={() => browse(p)}
                >{browsing === p.id ? "Browsing" : "Browse models"}</button>
                <button className="act-btn" title="Ask for its model list" onClick={() => test(p)}>Test</button>
                <button
                  className={"act-btn" + (editing === p.id ? " on" : "")}
                  title="Change its name, URL or key"
                  onClick={() => (editing === p.id ? reset() : edit(p))}
                >Edit</button>
                {confirmDel === p.id ? (
                  <>
                    <button
                      className="act-btn danger"
                      onClick={async () => {
                        setConfirmDel(null);
                        setProviders(await providerDelete(p.id));
                      }}
                    >Remove</button>
                    <button className="act-btn" onClick={() => setConfirmDel(null)}>Cancel</button>
                  </>
                ) : (
                  <button className="act-btn danger" title="Remove this provider" onClick={() => setConfirmDel(p.id)}><Icon of={X} size="sm" /></button>
                )}
              </div>
              {/* Editing happens on the row being edited, not in a form off
                  the bottom of the page. */}
              {editing === p.id && providerForm}
            </div>
          ))}
          {providers.length === 0 && (
            <div className="set-hint">Nothing configured yet.</div>
          )}
        </div>
      )}

      {browsing && browsingProv && (
        <div className="mb">
          <div className="mb-head">
            <BrandIcon name={brandForUrl(browsingProv.base_url) ?? brandForName(browsingProv.name)} size={15} className="inline" />
            <span className="mb-head-name">{browsingProv.name}</span>
            <div className="seg mb-tabs">
              <button className={"seg-btn" + (mbTab === "models" ? " on" : "")} onClick={() => setMbTab("models")}>
                Models{all ? ` · ${all.length}` : ""}
              </button>
              {isOpenRouter && (
                <>
                  <button
                    className={"seg-btn" + (mbTab === "routing" ? " on" : "")}
                    onClick={() => { setMbTab("routing"); if (!polOpen) openPolicy(); }}
                  >Routing{pol && ignored > 0 ? ` · ${ignored} excluded` : ""}</button>
                  <button
                    className={"seg-btn" + (mbTab === "activity" ? " on" : "")}
                    onClick={() => { setMbTab("activity"); setActOpen(true); }}
                  >Activity</button>
                </>
              )}
            </div>
            <span className="mb-spacer" />
            <button className="icon-btn" title="Close the catalogue" onClick={() => setBrowsing(null)}><Icon of={X} size="sm" /></button>
          </div>
          {/* Account-wide, so it is its own tab rather than part of a
              model's card: one rule, applied to every request this provider
              serves. */}
          {isOpenRouter && pol && mbTab === "routing" && (
            <div className="pol">
              <div className="pol-head">
                <span className="set-label">Routing policy</span>
                {/* Shown open or closed: whether a rule is in force, and
                    whether it still describes the directory, is the answer
                    someone came here for. */}
                <div className="set-hint">
                  {ignored === 0
                    ? "Nothing excluded."
                    : `Excluding ${ignored} provider${ignored === 1 ? "" : "s"}`}
                  {pol.resolved_at > 0 && ` · directory read ${ago(pol.resolved_at)}`}
                  {stale && " · out of date — new hosts are not covered"}
                </div>
              </div>
              {polOpen && draft && (
                <div className="pol-body">
                  {dir === null && !polErr && (
                    <div className="set-hint">Asking OpenRouter which hosts it knows…</div>
                  )}
                  <div className="set-label">Refuse these countries</div>
                  <div className="pol-chips">
                    {countries.map((c) => (
                      <button
                        key={c}
                        className={"pol-chip" + (draft.countries.includes(c) ? " on" : "")}
                        title={dir === null ? c : `${countryCount(c)} hosts name ${c}`}
                        onClick={() => toggleCountry(c)}
                      >{c}</button>
                    ))}
                  </div>
                  <label className="pol-check">
                    <input
                      type="checkbox"
                      checked={draft.unknown}
                      onChange={(e) => editDraft((d) => ({ ...d, unknown: e.target.checked }))}
                    />
                    Also block providers that report no country
                    {dir !== null && (
                      <span className="pol-count">({unknownCount} providers)</span>
                    )}
                  </label>
                  <div className="set-hint">
                    A country matches a host's headquarters or any of its datacenters,
                    so a company registered elsewhere is still caught by where it runs.
                  </div>
                  <div className="set-label">Blocked by name</div>
                  {draft.providers.length > 0 && (
                    <div className="pol-chips">
                      {draft.providers.map((s) => (
                        <button
                          key={s}
                          className="pol-chip on"
                          title={`Stop blocking ${s}`}
                          onClick={() => editDraft((d) => ({
                            ...d,
                            providers: d.providers.filter((x) => x !== s),
                          }))}
                        >
                          <BrandIcon name={brandForName(s)} size={12} className="inline" />
                          {s} <Icon of={X} size="sm" />
                        </button>
                      ))}
                    </div>
                  )}
                  {/* The chips remove; this adds. Without it the list could
                      only ever shrink, which is what a hand-edited
                      providers.json would leave behind. */}
                  <div className="pol-block">
                    <input
                      className="set-input"
                      placeholder="provider slug — e.g. baidu"
                      value={blockSlug}
                      onChange={(e) => setBlockSlug(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") addBlocked(); }}
                    />
                    <button
                      className="act-btn"
                      disabled={!blockSlug.trim()}
                      onClick={addBlocked}
                    >Block</button>
                  </div>
                  <div className="set-hint">
                    A name blocks that host for every model, whatever country it
                    reports. The slug is the one a pin uses — <code>deepinfra</code>,
                    not "DeepInfra".
                  </div>
                  <div className="pol-caps">
                    {(["prompt", "completion"] as const).map((side) => (
                      <label key={side} className="pol-cap">
                        {side === "prompt" ? "Default max $/M in" : "Default max $/M out"}
                        <input
                          className="set-input" type="number" step="0.01" min="0"
                          placeholder="no cap"
                          value={draft[side].text}
                          onChange={(ev) => {
                            const text = ev.target.value;
                            const bad = ev.target.validity.badInput;
                            editDraft((d) => ({ ...d, [side]: { text, bad } }));
                          }}
                        />
                      </label>
                    ))}
                  </div>
                  <div className="set-hint">
                    The default applies to every model that does not set its own ceiling.
                    A model that sets one replaces this rather than merging with it.
                  </div>
                  {polErr && <div className="set-notice">{polErr}</div>}
                  <div className="pol-acts">
                    <button className="set-done" disabled={polBusy} onClick={savePolicy}>
                      {polBusy ? "Saving…" : "Save policy"}
                    </button>
                  </div>
                  <div className="set-hint">
                    Saving reads the directory and compiles the list of hosts to refuse,
                    which is also how an out-of-date list is brought current. A directory
                    that will not load fails the save rather than storing a rule that
                    blocks nothing.
                  </div>
                </div>
              )}
            </div>
          )}
          {/* The other half of the policy above: that one says what will
              happen, this one says what already did. */}
          {isOpenRouter && mbTab === "activity" && (
            <div className="acty">
              <div className="acty-head">
                <span className="set-label">What actually ran</span>
                <div className="set-hint">
                  {browsingProv.has_management_key
                    ? `Management key ${browsingProv.management_key_hint
                      ? `…${browsingProv.management_key_hint}` : "saved"}`
                    : "Needs a management key"}
                </div>
              </div>
              {actOpen && (
                <div className="acty-panel">
                  <RoutingActivity prov={browsingProv} />
                  <div className="acty-key">
                    <input
                      className="set-input" type="password" autoComplete="off"
                      placeholder={browsingProv.has_management_key
                        ? "Replace the management key" : "OpenRouter management key"}
                      value={mgmtKey}
                      onChange={(e) => setMgmtKey(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && mgmtKey.trim()) saveMgmtKey(mgmtKey.trim());
                      }}
                    />
                    <button
                      className="act-btn"
                      disabled={mgmtBusy || !mgmtKey.trim()}
                      onClick={() => saveMgmtKey(mgmtKey.trim())}
                    >{mgmtBusy ? "Saving…" : "Save key"}</button>
                    {browsingProv.has_management_key && (
                      <button
                        className="act-btn danger"
                        disabled={mgmtBusy}
                        title="Clear the stored management key"
                        onClick={() => saveMgmtKey("")}
                      >Forget</button>
                    )}
                  </div>
                  {mgmtErr && <div className="set-notice">{mgmtErr}</div>}
                  <div className="set-hint">
                    Activity needs an OpenRouter management key — create one at
                    {" "}<code>openrouter.ai/settings/keys</code>. An inference key is
                    refused for this one call and works everywhere else. It is stored
                    beside the API key and never shown again.
                  </div>
                </div>
              )}
            </div>
          )}
          {mbTab === "models" && (<>
          {/* What this provider offers in the ＋ menu — the selection, kept
              apart from the catalogue it is chosen from. */}
          <div className="mb-startup-strip">
            <span className="mb-strip-label"><Icon of={Star} size="sm" fill="currentColor" /> In the ＋ menu</span>
            {starred.length === 0 ? (
              <span className="set-hint">
                {all && all.length > 0
                  ? "Nothing yet — pick a model below and add it to the startup list."
                  : "Nothing yet."}
              </span>
            ) : (
              starred.map((id) => (
                <span key={id} className="mb-strip-chip" title={id}>
                  <BrandIcon name={brandForModel(id)} size={12} className="inline" />
                  {all?.find((m) => m.id === id)?.name ?? id}
                  <button className="mb-strip-x" title="Remove from the ＋ menu" onClick={() => toggleStartup(id)}>
                    <Icon of={X} size="sm" />
                  </button>
                </span>
              ))
            )}
          </div>
          <div className="mb-controls">
            <input
              className="set-input mb-search"
              placeholder="Search models"
              aria-label="Search models"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="seg">
              {(["all", "free", "paid", "starred"] as const).map((f) => (
                <button
                  key={f}
                  className={"seg-btn" + (filter === f ? " on" : "")}
                  onClick={() => setFilter(f)}
                >{f === "all" ? "All" : f === "free" ? "Free"
                  : f === "paid" ? "Paid" : "Starred"}</button>
              ))}
            </div>
            <label className="mb-sort">
              <span className="set-hint">Sort</span>
              <select className="set-select mb-ctx" value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
                {SORTS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
              </select>
            </label>
            {/* The pin is the "default search": what is typed, filtered and
                sorted now becomes what the browser opens with. Lit when the
                current view is the saved one. */}
            <button
              className={"act-btn mb-default" + (isDefault ? " on" : "")}
              title={isDefault ? "This is the default view" : "Make this the default view"}
              onClick={pinDefault}
              disabled={isDefault}
            ><Icon of={Pin} size="sm" fill={isDefault ? "currentColor" : "none"} /> {isDefault ? "Default" : "Set default"}</button>
            {!isDefault && (
              <button className="act-btn" title="Back to the default view" onClick={resetToDefault}>Reset</button>
            )}
          </div>
          {sort === "used" && usedBy !== null && usedBy.size === 0 && (
            <div className="set-hint mb-wait">
              {usedErr
                ? "Most used needs the account's activity — add an OpenRouter management key below (Activity)."
                : "No activity recorded for this key yet, so nothing to order by."}
            </div>
          )}

          {browseErr ? (
            <div className="set-notice">{browseErr}</div>
          ) : all === undefined ? (
            <div className="set-hint mb-wait">Asking the provider…</div>
          ) : (
            <>
              <div className="mb-body">
                <div className="mb-list">
                  <div className="mb-list-head" aria-hidden="true">
                    <span>Model</span><span>Context</span><span>Input / output¹</span>
                  </div>
                  {shown.slice(0, limit).map((m) => (
                    <button
                      key={m.id}
                      className={"mb-item" + (sel?.id === m.id ? " on" : "")}
                      onClick={() => setPicked(m.id)}
                      aria-pressed={sel?.id === m.id}
                    >
                      <span className="mb-identity">
                        <span className="mb-item-name" title={m.id}>
                          <BrandIcon name={brandForModel(m.id)} size={14} className="inline" />
                          {m.name ?? m.id}
                        </span>
                        <span className="mb-item-tags">
                          {browsingProv?.startup_models.includes(m.id) && (
                            <span className="mb-star" title="On the startup list"><Icon of={Star} size="sm" fill="currentColor" /></span>
                          )}
                          {isFree(m) && <span className="mb-free">Free</span>}
                          {sort === "used" && (usedBy?.get(m.id) ?? 0) > 0 && (
                            <span title="Requests, last 30 days">{usedBy!.get(m.id)} requests</span>
                          )}
                          {sort === "newest" && m.created && <span title="Listed">{ago(m.created)}</span>}
                        </span>
                      </span>
                      <span className="mb-col mb-col-ctx" title="Context length">{fmtCtx(m.context_length)}</span>
                      <span className="mb-col mb-col-price" title="Input / output $ per million tokens">
                        {isFree(m) ? "$0 / $0" : `${fmtPrice(m.prompt_price).replace("/M", "")} / ${fmtPrice(m.completion_price).replace("/M", "")}`}
                      </span>
                    </button>
                  ))}
                  {shown.length === 0 && (
                    <div className="set-hint mb-wait">Nothing matches those filters.</div>
                  )}
                  {shown.length > limit && (
                    <button className="act-btn mb-more" onClick={() => setLimit((n) => n + PAGE)}>
                      Show {Math.min(PAGE, shown.length - limit)} more · {shown.length - limit} left
                    </button>
                  )}
                </div>
                {sel && (
                  <div className="mb-card">
                    <div className="mb-card-name">
                      <BrandIcon name={brandForModel(sel.id)} size={15} className="inline" />
                      {sel.name ?? sel.id}
                    </div>
                    <div className="mb-card-id">
                      <code title={sel.id}>{sel.id}</code>
                      <button className="act-btn" onClick={() => copyId(sel.id)}>
                        {copied ? "Copied" : "Copy id"}
                      </button>
                    </div>
                    <button
                      className={
                        "act-btn mb-startup" +
                        (browsingProv?.startup_models.includes(sel.id) ? " on" : "")
                      }
                      onClick={() => toggleStartup(sel.id)}
                    >
                      {browsingProv?.startup_models.includes(sel.id)
                        ? <><Icon of={Star} size="sm" fill="currentColor" /> Remove from startup list</>
                        : <><Icon of={Star} size="sm" /> Add to startup list</>}
                    </button>
                    <div className="mb-meta">
                      <span className="mb-k">Context</span>
                      <span className="mb-v">{fmtCtx(sel.context_length)}</span>
                      <span className="mb-k">Input</span>
                      <span className="mb-v">{fmtPrice(sel.prompt_price)}</span>
                      <span className="mb-k">Output</span>
                      <span className="mb-v">{fmtPrice(sel.completion_price)}</span>
                      {sel.modalities.length > 0 && (
                        <>
                          <span className="mb-k">Accepts</span>
                          <span className="mb-v">{sel.modalities.join(", ")}</span>
                        </>
                      )}
                    </div>
                    {sel.description && <div className="mb-desc">{sel.description}</div>}
                    {isOpenRouter && (
                      <div className="ep">
                        {primary && (
                          <div className="mb-pin">
                            <span>
                              Primary <strong>{primary}</strong>
                              {pol?.resolved_ignore[primary] && <span className="mb-pin-warn"> (blocked by policy)</span>}
                            </span>
                            {fallbacks.map((slug) => (
                              <span key={slug}>
                                Fallback <strong>{slug}</strong>
                                {pol?.resolved_ignore[slug] && <span className="mb-pin-warn"> (blocked by policy)</span>}
                              </span>
                            ))}
                            <button className="act-btn" onClick={() => pin(sel.id, null)}>
                              Clear providers
                            </button>
                          </div>
                        )}
                        <button className="act-btn" onClick={() => openEndpoints(sel.id)}>
                          {epOpen === sel.id ? "Hide providers"
                            : `Providers${endpoints[sel.id] ? ` (${endpoints[sel.id].length})` : ""}`}
                        </button>
                        {epErr?.model === sel.id && (
                          <div className="set-notice">{epErr.msg}</div>
                        )}
                        {epOpen === sel.id && (
                          <div className="ep-list">
                            {endpoints[sel.id] === undefined ? (
                              epErr?.model !== sel.id
                                && <div className="set-hint mb-wait">Asking the provider…</div>
                            ) : (
                              <>
                                <div className="set-hint">
                                  {fallbacks.length > 0
                                    ? "Clear providers to choose a new primary and fallback."
                                    : primary
                                      ? "Select another provider as the fallback."
                                      : "Select a primary provider, then a fallback."}
                                </div>
                                {/* Cheapest first, and the headings say what
                                    each column of figures is — "1M / 99.6%"
                                    told you nothing on its own. */}
                                <div className="ep-head">
                                  <span>Host</span>
                                  <span>Quant</span>
                                  <span>In / out $/M</span>
                                  <span>Ctx</span>
                                  <span>Up</span>
                                  <span />
                                </div>
                                {endpoints[sel.id].map((e) => {
                                  const role = primary === e.slug ? "Primary"
                                    : fallbacks.includes(e.slug) ? "Fallback" : null;
                                  const disabled = !!e.excluded || !e.slug || !!role || fallbacks.length > 0;
                                  const title = e.excluded ? `Excluded: ${e.excluded}`
                                    : role ?? (!e.slug ? "Provider unavailable"
                                      : fallbacks.length > 0 ? "Clear providers to change the selection"
                                        : `Set ${e.provider_name} as ${primary ? "fallback" : "primary"}`);
                                  return (
                                    <button
                                      type="button"
                                      key={e.tag}
                                      className={"ep-row"
                                        + (e.excluded ? " off" : "")
                                        + (role ? " on" : "")}
                                      disabled={disabled}
                                      aria-pressed={!!role}
                                      title={title}
                                      onClick={() => pin(sel.id, e.slug)}
                                    >
                                      <span className="ep-name">
                                        <BrandIcon name={brandForName(e.provider_name)} size={12} className="inline" />
                                        {e.provider_name}
                                      </span>
                                      <span className="ep-tag" data-label="Quantization">{e.quantization ?? ""}</span>
                                      <span className="ep-price" data-label="In / out $/M">
                                        {fmtPrice(e.prompt_price)} / {fmtPrice(e.completion_price)}
                                      </span>
                                      <span className="ep-ctx" data-label="Context">{fmtCtx(e.context_length)}</span>
                                      <span className="ep-up" data-label="Uptime">
                                        {e.uptime_30m == null ? "—" : `${e.uptime_30m.toFixed(1)}%`}
                                      </span>
                                      {e.excluded
                                        ? <span className="ep-off" data-label="Excluded">{e.excluded}</span>
                                        : role && <span className="ep-role">{role}</span>}
                                    </button>
                                  );
                                })}
                                <div className="set-hint">
                                  A pin names a provider, not a quantization — <code>wafer</code> and
                                  {" "}<code>wafer/fast</code> are two rows and one slug.
                                </div>
                              </>
                            )}
                            <div className="ep-caps">
                              {(["prompt", "completion"] as const).map((side) => (
                                <label key={side} className="ep-cap">
                                  {side === "prompt" ? "Max $/M in" : "Max $/M out"}
                                  <input
                                    className="set-input" type="number" step="0.01" min="0"
                                    placeholder={capHint(sel.id, side)}
                                    value={capText(sel.id, side)}
                                    onChange={(ev) =>
                                      setCap({
                                        key: capKey(sel.id, side),
                                        text: ev.target.value,
                                        bad: ev.target.validity.badInput,
                                      })}
                                    onBlur={(ev) => commitCap(sel.id, side, ev.currentTarget)}
                                    onKeyDown={(ev) => {
                                      if (ev.key === "Enter") commitCap(sel.id, side, ev.currentTarget);
                                    }}
                                  />
                                </label>
                              ))}
                            </div>
                            <div className="set-hint">
                              A ceiling here replaces the account default for this model rather
                              than merging with it, and applies whether or not a host is pinned.
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                  </div>
                )}
              </div>
              <div className="mb-price-note">¹ Prices in USD per million tokens.</div>
              <div className="mb-count">
                {shown.length === all.length
                  ? `${all.length} models`
                  : `${shown.length} of ${all.length} models`}
              </div>
            </>
          )}
          </>)}
        </div>
      )}

      {editing === null && (
        providers && providers.length > 0 && !addOpen ? (
          <button className="act-btn ma-add" onClick={() => setAddOpen(true)}>
            <Icon of={Plus} size="sm" /> Add a provider
          </button>
        ) : providerForm
      )}

    </div>
  );
}
