// The system this process runs on (types.ts).
import { posix } from "./posix.ts";
import type { HostPlatform } from "./types.ts";
import { windows } from "./windows.ts";

export type { CommandRules } from "./commands.ts";
export type { DaemonTarget, HostPlatform, OnLanCard, ProcessJob } from "./types.ts";

export const platform: HostPlatform = process.platform === "win32" ? windows : posix;
