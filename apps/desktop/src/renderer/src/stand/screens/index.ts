// All stand screens. A screen with `preview` is part of the visual check (`pnpm visual`).
// Feature tasks add their screens here: one entry per screen.
import type { StandScreen } from "../types";
import { chipScreens } from "./chips";
import { compactionScreens } from "./compaction";
import { composerScreens } from "./composer";
import { gallerySheet } from "./gallery";
import { gui015Screens } from "./gui015";
import { mcp052Screens } from "./mcp052";
import { mcp055Screens } from "./mcp055";
import { polish079Screens } from "./polish079";
import { polish083Screens } from "./polish083";
import { primitiveScreens } from "./primitives";
import { settingsScreens } from "./settings";
import { mcpScreens } from "./mcp";
import { shellScreen } from "./shell";
import { sidebarScreens } from "./sidebar";
import { transcriptScreens } from "./transcript";

export const screens: StandScreen[] = [shellScreen, ...primitiveScreens, gallerySheet, ...sidebarScreens, ...transcriptScreens, ...composerScreens, ...gui015Screens, ...chipScreens, ...settingsScreens, ...mcpScreens, ...mcp052Screens, ...mcp055Screens, ...compactionScreens, ...polish079Screens, ...polish083Screens];
