export * from "./domain.js";
export * from "./sort-keys.js";
export * from "./theme.js";
export * from "./storage.js";
export * from "./presets.js";
export * from "./workspace-draft.js";
import type { z } from "zod";
import type { Snapshot } from "./storage.js";
export type WorkspaceData = z.infer<typeof Snapshot>;
