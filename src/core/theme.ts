import { z } from "zod";
import { Id } from "./domain.js";

// Match complete CSS tokens only. Each functional notation has bounded channels.
const byte = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
const unit = "(?:0(?:\\.[0-9]+)?|1(?:\\.0+)?)";
const percent = "(?:(?:[1-9]?[0-9])(?:\\.[0-9]+)?|100(?:\\.0+)?)%";
const chroma = "(?:0(?:\\.[0-3][0-9]*|\\.4(?:0*)?)?)";
const hue = "(?:(?:[0-9]|[1-9][0-9]|[12][0-9]{2}|3[0-5][0-9])(?:\\.[0-9]+)?|360)";
const colorPattern = new RegExp(
  "^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})" +
  "|rgb\\(" + byte + " *, *" + byte + " *, *" + byte + "\\)" +
  "|rgb\\(" + byte + " +" + byte + " +" + byte + "\\)" +
  "|oklch\\((?:" + unit + "|" + percent + ") +" + chroma + " +" + hue + "\\))$"
);
const color = z.string().max(80).regex(colorPattern);
const backgroundOptions = {
  overlayOpacity: z.number().min(0).max(0.85), blurPx: z.number().min(0).max(32),
};
const background = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("solid"), value: color, ...backgroundOptions }),
  z.strictObject({ type: z.literal("gradient"), value: z.array(color).min(2).max(5), ...backgroundOptions }),
  z.strictObject({ type: z.literal("image"), value: z.strictObject({ assetId: Id }), ...backgroundOptions }),
]);
export const ThemeSchemaV1 = z.strictObject({
  meta: z.strictObject({ id: Id, name: z.string().min(1).max(80), mode: z.enum(["light", "dark"]), schemaVersion: z.literal(1) }),
  colors: z.strictObject({
    bgCanvas: color, bgSurface: color, bgSurfaceHover: color, textPrimary: color,
    textSecondary: color, borderSubtle: color, accent: color, accentForeground: color,
  }),
  background,
  typography: z.strictObject({ fontFamily: z.enum(["system", "serif", "mono"]), scale: z.enum(["compact", "comfortable", "spacious"]) }),
  shape: z.strictObject({
    cardRadiusPx: z.number().min(0).max(28), iconRadiusPx: z.number().min(0).max(24),
    glassOpacity: z.number().min(0).max(1), shadowLevel: z.enum(["none", "soft", "elevated"]),
  }),
  motion: z.strictObject({ hoverLift: z.boolean(), reducedMotionFallback: z.literal(true) }),
});
export type Theme = z.infer<typeof ThemeSchemaV1>;
export const themeJsonSchema = z.toJSONSchema(ThemeSchemaV1);
const fonts = {
  system: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", Inter, system-ui, sans-serif',
  serif: 'Georgia, serif',
  mono: 'ui-monospace, monospace',
};
export function themeVariables(input: Theme): Record<`--dt-${string}`, string> {
  const { colors: c, background: b, typography: t, shape: s, motion: m } = ThemeSchemaV1.parse(input);
  let backdrop: string;
  switch (b.type) {
    case "solid": backdrop = b.value; break;
    case "gradient": backdrop = `linear-gradient(145deg, ${b.value.join(", ")})`; break;
    case "image": backdrop = `url("/api/v1/assets/${b.value.assetId}")`; break;
  }
  return {
    "--dt-canvas": c.bgCanvas, "--dt-surface": c.bgSurface, "--dt-surface-hover": c.bgSurfaceHover,
    "--dt-text": c.textPrimary, "--dt-muted": c.textSecondary, "--dt-border": c.borderSubtle,
    "--dt-accent": c.accent, "--dt-accent-foreground": c.accentForeground, "--dt-background": backdrop,
    "--dt-overlay": String(b.overlayOpacity), "--dt-blur": b.blurPx + "px",
    "--dt-font": fonts[t.fontFamily], "--dt-scale": { compact: "0.9", comfortable: "1", spacious: "1.1" }[t.scale],
    "--dt-card-radius": s.cardRadiusPx + "px", "--dt-icon-radius": s.iconRadiusPx + "px",
    "--dt-glass-opacity": String(s.glassOpacity), "--dt-shadow": { none: "none", soft: "0 3px 14px #0001", elevated: "0 12px 32px #0003" }[s.shadowLevel],
    "--dt-hover-lift": m.hoverLift ? "-2px" : "0px",
  };
}
