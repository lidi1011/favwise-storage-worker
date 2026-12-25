import type { Plan } from "./domain.js";
import { ThemeSchemaV1, type Theme } from "./theme.js";

function preset(id: string, name: string, mode: "light" | "dark", colors: Theme["colors"], overrides: Partial<Theme> = {}): Theme {
  return ThemeSchemaV1.parse({
    meta: { id, name, mode, schemaVersion: 1 }, colors,
    background: { type: "solid", value: colors.bgCanvas, overlayOpacity: 0, blurPx: 0 },
    typography: { fontFamily: "system", scale: "comfortable" },
    shape: { cardRadiusPx: 20, iconRadiusPx: 12, glassOpacity: 1, shadowLevel: "soft" },
    motion: { hoverLift: true, reducedMotionFallback: true }, ...overrides,
  });
}

export const builtInThemes: ReadonlyArray<{ plan: Plan; theme: Theme }> = [
  // Free base themes (BoardUI-inspired luminous soft-tray light & dark defaults)
  { plan: "free", theme: preset("light", "极简亮白", "light", {
    bgCanvas: "#ffffff", bgSurface: "#f4f6f9", bgSurfaceHover: "#eaedf3", textPrimary: "#0f172a",
    textSecondary: "#525c6e", borderSubtle: "#e4e8f0", accent: "#2463eb", accentForeground: "#ffffff",
  }) },
  { plan: "free", theme: preset("dark", "深空暗黑", "dark", {
    bgCanvas: "#0c0e14", bgSurface: "#151923", bgSurfaceHover: "#1e2433", textPrimary: "#f3f5f9",
    textSecondary: "#9aa4b8", borderSubtle: "#262e40", accent: "#2463eb", accentForeground: "#ffffff",
  }) },

  // Pro curated themes (first batch selected by user on 2026-12-11)
  { plan: "pro", theme: preset("archival-index", "日式档案索引盒", "light", {
    bgCanvas: "#f3f1ec", bgSurface: "#fcfbf8", bgSurfaceHover: "#ebe7de", textPrimary: "#181a18",
    textSecondary: "#5d5a52", borderSubtle: "#dedad0", accent: "#b84027", accentForeground: "#ffffff",
  }, {
    shape: { cardRadiusPx: 14, iconRadiusPx: 10, glassOpacity: 1, shadowLevel: "soft" },
  }) },
  { plan: "pro", theme: preset("terminal-yellow", "明黄航站导视", "light", {
    bgCanvas: "#ffffff", bgSurface: "#f5f5f2", bgSurfaceHover: "#fff7cc", textPrimary: "#111214",
    textSecondary: "#52525b", borderSubtle: "#d4d4d0", accent: "#f2c400", accentForeground: "#111214",
  }, {
    shape: { cardRadiusPx: 6, iconRadiusPx: 4, glassOpacity: 1, shadowLevel: "none" },
  }) },
  { plan: "pro", theme: preset("design-annual", "设计年鉴印张", "light", {
    bgCanvas: "#f5f4f6", bgSurface: "#faf9fb", bgSurfaceHover: "#e3e4f6", textPrimary: "#16181a",
    textSecondary: "#55585e", borderSubtle: "#c9c7c4", accent: "#16181a", accentForeground: "#f5f4f6",
  }, {
    background: { type: "gradient", value: ["#faf6f5", "#f5f4f6", "#eef3ef"], overlayOpacity: 0, blurPx: 0 },
    shape: { cardRadiusPx: 0, iconRadiusPx: 0, glassOpacity: 1, shadowLevel: "none" },
    motion: { hoverLift: false, reducedMotionFallback: true },
  }) },
  { plan: "pro", theme: preset("emission-rail", "光谱刻线工作台", "dark", {
    bgCanvas: "#111317", bgSurface: "#181c23", bgSurfaceHover: "#222834", textPrimary: "#ecebe4",
    textSecondary: "#9ea3ae", borderSubtle: "#2a303d", accent: "#f4d35e", accentForeground: "#111317",
  }, {
    typography: { fontFamily: "mono", scale: "compact" },
    shape: { cardRadiusPx: 2, iconRadiusPx: 2, glassOpacity: 1, shadowLevel: "none" },
    motion: { hoverLift: false, reducedMotionFallback: true },
  }) },
];

export function resolveTheme(id: string, custom: ReadonlyArray<{ tokens: Theme }>, plan: Plan): Theme {
  const preset = builtInThemes.find(p => p.theme.meta.id === id);
  const selected = preset?.theme ?? custom.find(t => t.tokens.meta.id === id)?.tokens;
  if (selected && (preset?.plan === "free" || plan === "pro")) return selected;
  return builtInThemes.find(p => p.theme.meta.id === (selected?.meta.mode ?? "light"))!.theme;
}
