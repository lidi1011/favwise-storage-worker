import { z } from "zod";

export const Plan = z.enum(["free", "pro"]);
export type Plan = z.infer<typeof Plan>;
export const StorageBackendType = z.enum(["default", "cloudflare"]);
export type StorageBackendType = z.infer<typeof StorageBackendType>;
export const TokenScope = z.enum(["read", "read-write"]);
export type TokenScope = z.infer<typeof TokenScope>;

export const Id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const rawIsoDatetime = z.iso.datetime();
const SUB_MS_NONZERO = /\.\d{3}[0-9]*[1-9][0-9]*(?:Z|[+-]\d{2}:\d{2})$/i;
export function normalizeIsoTimestamp(value: string): string {
  if (SUB_MS_NONZERO.test(value)) {
    throw new RangeError("Sub-millisecond ISO timestamp precision is not supported");
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new RangeError("Invalid ISO timestamp");
  return new Date(ms).toISOString();
}
export const IsoTimestamp = z.preprocess(
  (v) =>
    typeof v === "string" && rawIsoDatetime.safeParse(v).success && !SUB_MS_NONZERO.test(v)
      ? normalizeIsoTimestamp(v)
      : v,
  rawIsoDatetime.refine((s) => !SUB_MS_NONZERO.test(s), "Sub-millisecond ISO timestamp precision is not supported"),
);
export const SortKey = z.string().max(256).regex(/^[A-Za-z][A-Za-z0-9]+$/).refine(key => {
  const code = key.charCodeAt(0);
  const integerLength = code >= 97 ? code - 95 : 92 - code;
  return key.length >= integerLength && (key.length === integerLength || !key.endsWith("0")) && key !== "A" + "0".repeat(26);
});
export const Version = z.int().positive();
const name = z.string().trim().min(1).max(256);
const entity = { id: Id, version: Version };
const ordered = { ...entity, sortKey: SortKey };
export const DisplayStyle = z.enum(["app", "strip", "card"]);
export const Group = z.strictObject({ ...ordered, name, displayStyleOverride: DisplayStyle.nullable() });
export type Group = z.infer<typeof Group>;
export const Folder = z.strictObject({ ...ordered, name, groupId: Id });
export type Folder = z.infer<typeof Folder>;

export const Bookmark = z.strictObject({
  ...ordered, url: z.httpUrl(), title: name, summary: z.string().max(2048),
  iconAsset: Id.nullable(), groupId: Id.nullable(), folderId: Id.nullable(),
  tagIds: z.array(Id).refine(ids=>new Set(ids).size===ids.length), clickCount: z.int().nonnegative(),
  createdAt: IsoTimestamp, updatedAt: IsoTimestamp,
}).refine(b => b.folderId === null || b.groupId !== null, "A folder belongs to a group");
export type Bookmark = z.infer<typeof Bookmark>;
export const Tag = z.strictObject({ ...entity, name });
export type Tag = z.infer<typeof Tag>;
export const SearchEngine = z.strictObject({
  id: Id, name, template: z.string().max(2048).refine(value => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password &&
        !url.host.includes("%") && (url.pathname + url.search + url.hash).includes("%s");
    } catch { return false; }
  }, "Use an HTTPS search URL containing %s"),
});
export const builtInSearchEngines = [
  { id: "google", name: "Google", template: "https://www.google.com/search?q=%s" },
  { id: "baidu", name: "百度", template: "https://www.baidu.com/s?wd=%s" },
  { id: "bing", name: "Bing", template: "https://www.bing.com/search?q=%s" },
  { id: "github", name: "GitHub", template: "https://github.com/search?q=%s" },
];
const wallpaperHex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const CustomGradient = z.strictObject({
  id: Id,
  name: z.string().trim().min(1).max(64),
  colors: z.array(wallpaperHex).min(2).max(4),
  angle: z.int().min(0).max(360).default(135),
  style: z.enum(["linear", "radial", "mesh"]).default("linear"),
});
export type CustomGradient = z.infer<typeof CustomGradient>;
export const LocalePreference = z.enum(["auto", "zh-CN", "en"]);
export type LocalePreference = z.infer<typeof LocalePreference>;
export const Wallpaper = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({
    kind: z.literal("gradient"),
    colors: z.array(wallpaperHex).min(2).max(4),
    angle: z.int().min(0).max(360).default(135),
    style: z.enum(["linear", "radial", "mesh"]).default("linear"),
    blurPx: z.int().min(0).max(32).default(0),
    dimOpacity: z.number().min(0).max(0.75).default(0),
  }),
  z.strictObject({
    kind: z.literal("url"),
    url: z.string().trim().min(1).max(2048).refine(value => {
      try {
        const u = new URL(value);
        return u.protocol === "https:";
      } catch {
        return false;
      }
    }, "Use an HTTPS URL"),
    mediaType: z.enum(["image", "video"]).default("image"),
    blurPx: z.int().min(0).max(32).default(0),
    dimOpacity: z.number().min(0).max(0.75).default(0.12),
  }),
  z.strictObject({
    kind: z.literal("asset"),
    assetId: Id,
    blurPx: z.int().min(0).max(32).default(0),
    dimOpacity: z.number().min(0).max(0.75).default(0.12),
  }),
  z.strictObject({
    kind: z.literal("local"),
    mediaType: z.enum(["image", "video"]),
    fileName: z.string().max(256).default(""),
    blurPx: z.int().min(0).max(32).default(0),
    dimOpacity: z.number().min(0).max(0.75).default(0.12),
  }),
]);
export type Wallpaper = z.infer<typeof Wallpaper>;

export const builtInGradientWallpapers: ReadonlyArray<{
  id: string;
  zh: string;
  en: string;
  colors: [string, string, ...string[]];
  angle: number;
  style: "linear" | "radial" | "mesh";
}> = [
  { id: "morning-mist", zh: "晨雾微光", en: "Morning Mist", colors: ["#f4f8ff", "#dce8ff", "#f6f2ff"], angle: 135, style: "mesh" },
  { id: "clear-sky", zh: "晴空流云", en: "Clear Sky", colors: ["#dbeafe", "#eff6ff", "#cffafe"], angle: 145, style: "linear" },
  { id: "aurora-mint", zh: "极光青岚", en: "Aurora Mint", colors: ["#d1fae5", "#dbeafe", "#ede9fe"], angle: 125, style: "mesh" },
  { id: "warm-apricot", zh: "落日暖杏", en: "Warm Apricot", colors: ["#ffedd5", "#fce7f3", "#e0e7ff"], angle: 135, style: "linear" },
  { id: "sakura-dusk", zh: "樱雾晚霞", en: "Sakura Dusk", colors: ["#fdf2f8", "#ede9fe", "#dbeafe"], angle: 150, style: "mesh" },
  { id: "celadon", zh: "抹茶青瓷", en: "Celadon", colors: ["#e7f0e6", "#f5f2eb", "#dbe7e4"], angle: 135, style: "linear" },
  { id: "amber-paper", zh: "琥珀纸韵", en: "Amber Paper", colors: ["#fef3c7", "#fde68a", "#fffbeb"], angle: 140, style: "radial" },
  { id: "lavender-haze", zh: "薰衣草雾", en: "Lavender Haze", colors: ["#ede9fe", "#f5d0fe", "#e0f2fe"], angle: 120, style: "linear" },
  { id: "twilight-blue", zh: "暮色蓝调", en: "Twilight Blue", colors: ["#1e3a8a", "#312e81", "#0f172a"], angle: 145, style: "mesh" },
  { id: "deep-ocean", zh: "深海极夜", en: "Deep Ocean", colors: ["#0f172a", "#134e4a", "#1e293b"], angle: 135, style: "linear" },
  { id: "night-aurora", zh: "暗夜极光", en: "Night Aurora", colors: ["#090d16", "#1e1b4b", "#115e59"], angle: 155, style: "mesh" },
  { id: "ember-night", zh: "熔岩暮影", en: "Ember Night", colors: ["#18181b", "#451a03", "#3b0764"], angle: 135, style: "mesh" },
];

export const UserPreferences = z.strictObject({
  version: Version, locale: LocalePreference, displayStyle: DisplayStyle,
  groupLayout: z.preprocess((v) => (v === "top" ? "left" : v), z.enum(["left", "right"])),
  themeId: Id, showSearch: z.boolean(),
  openInNewTab: z.boolean(),
  iconSize: z.int().min(48).max(84).default(64),
  stripSize: z.int().min(160).max(280).default(210),
  cardSize: z.int().min(200).max(340).default(250),
  wallpaper: Wallpaper.default({ kind: "none" }),
  customGradients: z
    .array(CustomGradient)
    .max(12)
    .refine(
      (items) => new Set(items.map((i) => i.id)).size === items.length,
      "Custom gradient IDs must be unique",
    )
    .default([]),
  searchEngines: z.array(SearchEngine).max(64).refine(engines => {
    const ids=new Set(engines.map(e=>e.id));
    return ids.size===engines.length && engines.every(e=>{
      const builtIn=builtInSearchEngines.find(b=>b.id===e.id);
      return !builtIn || e.template===builtIn.template;
    });
  }).transform(engines=>[...builtInSearchEngines.map(e=>({...e})),
    ...engines.filter(e=>!builtInSearchEngines.some(b=>b.id===e.id))]).refine(engines=>engines.length<=64)
    .default(()=>builtInSearchEngines.map(e=>({...e}))),
  defaultSearchEngine: Id.default("google"),
}).refine(p => new Set(p.searchEngines.map(e => e.id)).size === p.searchEngines.length &&
  p.searchEngines.some(e => e.id === p.defaultSearchEngine), "Select an existing, unique search engine");
export type UserPreferences = z.infer<typeof UserPreferences>;

export interface Viewer {
  user: {
    id: string;
    name: string;
    email: string;
    image?: string | null;
    googleImage?: string | null;
    twoFactorEnabled: boolean;
  };
  plan: Plan;
  storageBackend: StorageBackendType;
  isAdmin?: boolean;
  announcement?: { text: string; tone: "info" | "warning" } | null;
}

export const defaultPreferences = UserPreferences.parse({
  version: 1, locale: "zh-CN", displayStyle: "app", groupLayout: "left", themeId: "light",
  showSearch: true, openInNewTab: true,
});
