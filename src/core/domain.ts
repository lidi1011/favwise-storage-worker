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

const STRICT_IPV4_RE =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)){3}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const VALID_PORT_RE = /^[1-9]\d{0,4}$/;
const NON_PUBLIC_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
  ".localdomain",
] as const;

export function isStrictIpv4(host: string): boolean {
  return STRICT_IPV4_RE.test(host);
}

export function isLocalOrNonPublicHost(host: string): boolean {
  const normalized = host.replace(/\.+$/, "").toLowerCase();
  if (!normalized || normalized === "localhost" || !normalized.includes(".")) return true;
  return NON_PUBLIC_HOST_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function isPublicIpv4(ip: string): boolean {
  if (!STRICT_IPV4_RE.test(ip)) return false;
  const parts = ip.split(".").map(Number);
  const [a, b, c, d] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 168 && b === 63 && c === 129 && d === 16) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function parseIpv6Hextets(ip: string): number[] | null {
  const lower = ip.toLowerCase();
  const dbl = lower.indexOf("::");
  if (dbl !== -1 && lower.indexOf("::", dbl + 2) !== -1) return null;
  const left = dbl === -1 ? lower.split(":") : dbl === 0 ? [] : lower.slice(0, dbl).split(":");
  const right = dbl === -1 || dbl + 2 === lower.length ? [] : lower.slice(dbl + 2).split(":");
  const missing = 8 - (left.length + right.length);
  if (dbl === -1 ? missing !== 0 : missing < 1) return null;
  const parts = [...left, ...Array<string>(missing).fill("0"), ...right];
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    nums.push(Number.parseInt(part, 16));
  }
  return nums;
}

function isPublicIpv6(ip: string): boolean {
  const parts = parseIpv6Hextets(ip);
  if (!parts) return false;
  const p0 = parts[0]!;
  const p1 = parts[1]!;
  if ((p0 & 0xe000) !== 0x2000) return false;
  if (
    p0 === 0x2001 &&
    (p1 === 0x0000 || p1 === 0x0db8 || (p1 & 0xfff0) === 0x0010 || (p1 & 0xfff0) === 0x0020)
  ) {
    return false;
  }
  if (p0 === 0x2002 || p0 === 0x3ffe) return false;
  return true;
}

export function isValidBookmarkUrl(value: string): boolean {
  if (!value || value.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(value)) return false;
  const schemeMatch = /^https?:\/\//i.exec(value);
  if (!schemeMatch) return false;
  const rest = value.slice(schemeMatch[0].length);
  const authEnd = rest.search(/[/?#]/);
  const authority = authEnd === -1 ? rest : rest.slice(0, authEnd);
  if (!authority || authority.includes("\\")) return false;
  const atIndex = authority.lastIndexOf("@");
  const hostPort = atIndex === -1 ? authority : authority.slice(atIndex + 1);
  if (!hostPort) return false;

  let rawHost: string;
  let rawPort: string | undefined;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1) return false;
    rawHost = hostPort.slice(0, close + 1);
    const tail = hostPort.slice(close + 1);
    if (tail.length > 0) {
      if (!tail.startsWith(":")) return false;
      rawPort = tail.slice(1);
    }
  } else {
    const colon = hostPort.indexOf(":");
    if (colon !== -1) {
      if (hostPort.indexOf(":", colon + 1) !== -1) return false;
      rawHost = hostPort.slice(0, colon);
      rawPort = hostPort.slice(colon + 1);
    } else {
      rawHost = hostPort;
    }
  }
  if (!rawHost || rawHost.includes("%")) return false;
  if (rawPort !== undefined) {
    if (!VALID_PORT_RE.test(rawPort)) return false;
    const portNum = Number(rawPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const hostname = parsed.hostname;
  if (!hostname) return false;

  if (rawHost.startsWith("[")) {
    if (!rawHost.endsWith("]") || !hostname.startsWith("[") || !hostname.endsWith("]")) return false;
    const inner = rawHost.slice(1, -1);
    if (!inner || !/^[0-9a-fA-F:.]+$/.test(inner)) return false;
    if (inner.includes(".")) {
      const lastColon = inner.lastIndexOf(":");
      if (lastColon === -1 || !isStrictIpv4(inner.slice(lastColon + 1))) return false;
    }
    return true;
  }
  if (hostname.startsWith("[")) return false;

  // Reject WHATWG URL silent normalization of integer/hex/octal/shorthand/trailing-dot IPv4 forms.
  if (isStrictIpv4(hostname)) return rawHost === hostname;
  if (isStrictIpv4(rawHost)) return false;

  if (hostname.length > 253) return false;
  if (rawHost.startsWith(".") || rawHost.endsWith(".") || rawHost.includes("..")) return false;
  if (hostname.startsWith(".") || hostname.endsWith(".") || hostname.includes("..")) return false;
  const labels = hostname.split(".");
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return false;
  }
  const lastLabel = labels[labels.length - 1]!;
  if (/^\d+$/.test(lastLabel)) return false;
  return true;
}

export const BookmarkUrl = z.string().max(4096).refine(isValidBookmarkUrl, "Use a valid HTTP or HTTPS URL");

const legacyHttpUrl = z.httpUrl();

/** Matches URLs accepted by pre-bookmark-url-v2 Workers and legacy z.httpUrl() records. */
export function isLegacyWorkerBookmarkUrl(value: string): boolean {
  return legacyHttpUrl.safeParse(value).success;
}

/**
 * Persisted bookmark URL schema: admits strict BookmarkUrl plus legacy z.httpUrl() records
 * so existing workspaces, exports, backups, and migrations never break on historical rows.
 * New writes and user-supplied inputs must validate against strict BookmarkUrl.
 */
export const StoredBookmarkUrl = z
  .string()
  .refine(
    (value) => isValidBookmarkUrl(value) || isLegacyWorkerBookmarkUrl(value),
    "Use a valid HTTP or HTTPS URL",
  );

export function isPublicFetchableBookmarkUrl(value: string): boolean {
  if (!isValidBookmarkUrl(value)) return false;
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
  const host = parsed.hostname;
  if (isStrictIpv4(host)) return isPublicIpv4(host);
  if (host.startsWith("[") && host.endsWith("]")) return isPublicIpv6(host.slice(1, -1));
  return !isLocalOrNonPublicHost(host);
}

export function isIconHorseEligibleUrl(value: string): boolean {
  if (!isPublicFetchableBookmarkUrl(value)) return false;
  const host = new URL(value).hostname;
  return !isStrictIpv4(host) && !host.startsWith("[");
}

/** Auto-preview skips all IPv4/IPv6 literals (including public IPs), local/LAN hosts, and plain HTTP. */
export function isAutoPreviewBookmarkUrl(value: string): boolean {
  return isIconHorseEligibleUrl(value);
}

export const IconBg = z
  .union([
    z.literal("theme"),
    z.literal("transparent"),
    z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .transform((s) => s.toLowerCase()),
  ])
  .nullable()
  .default(null);
export type IconBg = z.infer<typeof IconBg>;
export const IconScale = z.int().min(50).max(140).default(100);
export type IconScale = z.infer<typeof IconScale>;
export const IconTextMode = z.enum(["initial", "double"]).default("initial");
export type IconTextMode = z.infer<typeof IconTextMode>;

let graphemeSegmenter: Intl.Segmenter | null | undefined;

export function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (graphemeSegmenter === undefined) {
    graphemeSegmenter =
      typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
        : null;
  }
  if (graphemeSegmenter) {
    const out: string[] = [];
    for (const part of graphemeSegmenter.segment(text)) {
      out.push(part.segment);
    }
    return out;
  }
  return Array.from(text);
}

export function resolveIconGlyphText(
  title: string,
  mode: "initial" | "double" = "initial",
): string {
  const trimmed = title.trim();
  if (!trimmed) return "·";
  const maxGlyphs = mode === "double" ? 2 : 1;
  const picked: string[] = [];
  for (const seg of splitGraphemes(trimmed)) {
    if (/^\s+$/.test(seg)) continue;
    picked.push(seg);
    if (picked.length >= maxGlyphs) break;
  }
  if (picked.length === 0) return "·";
  const upper = picked.join("").toLocaleUpperCase();
  return splitGraphemes(upper).slice(0, maxGlyphs).join("") || "·";
}

export const builtInIconColors: ReadonlyArray<{
  hex: string;
  zh: string;
  en: string;
}> = [
  { hex: "#ffffff", zh: "纯白", en: "Pure White" },
  { hex: "#1e2430", zh: "深炭黑", en: "Charcoal" },
  { hex: "#b56565", zh: "绯陶红", en: "Terracotta Red" },
  { hex: "#be7060", zh: "砖红釉", en: "Brick Glaze" },
  { hex: "#c4825c", zh: "暖陶橙", en: "Warm Clay" },
  { hex: "#c9945d", zh: "杏仁橘", en: "Almond Ochre" },
  { hex: "#bea05a", zh: "麦穗金", en: "Wheat Gold" },
  { hex: "#989f68", zh: "橄榄苔", en: "Olive Moss" },
  { hex: "#7c9670", zh: "鼠尾草", en: "Sage Green" },
  { hex: "#64937c", zh: "松烟绿", en: "Pine Mist" },
  { hex: "#5c908a", zh: "青瓷绿", en: "Celadon Teal" },
  { hex: "#5d8ca0", zh: "海盐青", en: "Sea Salt Blue" },
  { hex: "#6482ae", zh: "雾霾蓝", en: "Haze Blue" },
  { hex: "#7176a8", zh: "暮光靛", en: "Twilight Indigo" },
  { hex: "#8a76a2", zh: "丁香紫", en: "Lilac Mist" },
  { hex: "#9f7295", zh: "烟灰莓", en: "Dusty Berry" },
  { hex: "#b07587", zh: "豆沙粉", en: "Rose Bean" },
  { hex: "#967e6d", zh: "暖咖棕", en: "Warm Mocha" },
  { hex: "#757e8c", zh: "石板灰", en: "Slate Gray" },
];

export const morandiAutoIconColors: ReadonlyArray<string> = builtInIconColors
  .slice(2)
  .map((c) => c.hex);

export function resolveAutoIconBg(seed: string): string {
  const normalized = seed.trim().toLowerCase();
  const bytes = new TextEncoder().encode(normalized);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return morandiAutoIconColors[hash % morandiAutoIconColors.length]!;
}

const ICON_DARK_TEXT = "#1e2430";

function srgbChannelLuminance(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function hexRelativeLuminance(hex: string): number | null {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match) return null;
  const raw = match[1]!;
  const r = Number.parseInt(raw.slice(0, 2), 16);
  const g = Number.parseInt(raw.slice(2, 4), 16);
  const b = Number.parseInt(raw.slice(4, 6), 16);
  return (
    0.2126 * srgbChannelLuminance(r) +
    0.7152 * srgbChannelLuminance(g) +
    0.0722 * srgbChannelLuminance(b)
  );
}

const ICON_DARK_TEXT_LUM = hexRelativeLuminance(ICON_DARK_TEXT)!;

export function contrastIconText(hex: string): "#ffffff" | "#1e2430" {
  const lum = hexRelativeLuminance(hex);
  if (lum === null) return "#ffffff";
  const crWhite = (1 + 0.05) / (lum + 0.05);
  const crDark = (lum + 0.05) / (ICON_DARK_TEXT_LUM + 0.05);
  return crWhite >= crDark ? "#ffffff" : ICON_DARK_TEXT;
}

export const Bookmark = z.strictObject({
  ...ordered, url: StoredBookmarkUrl, title: name, summary: z.string().max(2048),
  iconAsset: Id.nullable(), iconBg: IconBg, iconScale: IconScale, iconTextMode: IconTextMode,
  groupId: Id.nullable(), folderId: Id.nullable(),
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

export function isSafeJsonbText(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0) return false;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function sanitizeWallpaperName(raw: string, maxUnits = 64): string {
  let cleaned = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cleaned += raw.slice(i, i + 2);
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    cleaned += raw[i]!;
  }
  const trimmed = cleaned.trim();
  if (trimmed.length <= maxUnits) return trimmed;
  let out = "";
  for (const ch of trimmed) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out.trimEnd();
}

const httpsWallpaperUrl = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      const u = new URL(value);
      return u.protocol === "https:";
    } catch {
      return false;
    }
  }, "Use an HTTPS URL");
const wallpaperName = z
  .string()
  .trim()
  .max(64)
  .refine(isSafeJsonbText, "Wallpaper name contains unsupported characters")
  .default("");
export const CustomWallpaper = z.discriminatedUnion("kind", [
  z.strictObject({
    id: Id,
    kind: z.literal("asset"),
    assetId: Id,
    name: wallpaperName,
  }),
  z.strictObject({
    id: Id,
    kind: z.literal("url"),
    url: httpsWallpaperUrl,
    mediaType: z.enum(["image", "video"]).default("image"),
    name: wallpaperName,
  }),
]);
export type CustomWallpaper = z.infer<typeof CustomWallpaper>;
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
export const DockLabelStyle = z.enum(["pill", "bare"]);
export type DockLabelStyle = z.infer<typeof DockLabelStyle>;
export const TextScale = z.enum(["sm", "md", "lg", "xl"]);
export type TextScale = z.infer<typeof TextScale>;
export const textScaleFactors: Readonly<Record<TextScale, number>> = {
  sm: 0.9,
  md: 1,
  lg: 1.12,
  xl: 1.25,
};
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
    url: httpsWallpaperUrl,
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
  dockLabelStyle: DockLabelStyle.default("pill"),
  dockAutoHide: z.boolean().default(false),
  textScale: TextScale.default("md"),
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
  customWallpapers: z
    .array(CustomWallpaper)
    .max(8)
    .refine((items) => {
      if (new Set(items.map((i) => i.id)).size !== items.length) return false;
      const targets = new Set<string>();
      for (const item of items) {
        const key = item.kind === "asset" ? `asset:${item.assetId}` : `url:${item.url}`;
        if (targets.has(key)) return false;
        targets.add(key);
      }
      return true;
    }, "Custom wallpaper IDs and targets must be unique")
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
