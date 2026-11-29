// Daemon protocol client, framework-free. React bindings: `client/react`.
export { CLOSE_AUTH_FAILED, CommandError, DaemonClient, compareProtocol, createDaemonClient, supportsChanges, supportsChapters, supportsChipProposals, supportsQuestions, supportsPlan, supportsContextUsage, supportsScratch, supportsChat, supportsSetModel, supportsStartChip, supportsTurnStats, supportsTurnSummary, supportsTurnChanges, supportsConnectors, supportsCancelLogin, supportsModelAutoload, supportsMemorySearch, supportsMemoryFiles, modelLoadKey, mcpStatusKey, toolCallKey, toolCallKeys, type ConnectionTestTarget, type CreateInput, type ModelSetResult } from "./client.ts";
export type * from "./types.ts";
export { PROTOCOL_VERSION } from "@code-gremlin/daemon/src/protocol.ts";
