import type { Dictionary } from "./ru";
import { settingsEn } from "./settings";
import { sidebarEn } from "./sidebar";
import { gui015En } from "./gui015";
import { polish065En } from "./polish065";
import { chip027En } from "./chip027";
import { chips025En } from "./chips025";
import { chipsEn } from "./chips";
import { cli234En } from "./cli234";
import { cli237En } from "./cli237";
import { gui033En } from "./gui033";
import { permissionsEn } from "./permissions";
import { mcp052En } from "./mcp052";
import { conn040En } from "./conn040";
import { mcp051En } from "./mcp051";
import { mcp055En } from "./mcp055";
import { mcp181En } from "./mcp181";
import { mcp182En } from "./mcp182";
import { mcp184En } from "./mcp184";
import { compactionEn } from "./compaction";
import { compact060En } from "./compact060";
import { compact063En } from "./compact063";
import { polish068En } from "./polish068";
import { polish088En } from "./polish088";
import { polish066En } from "./polish066";
import { polish079En } from "./polish079";
import { polish080En } from "./polish080";
import { polish081En } from "./polish081";
import { polish109En } from "./polish109";
import { polish113En } from "./polish113";
import { polish117En } from "./polish117";
import { rel129En } from "./rel129";
import { mem130En } from "./mem130";
import { web136En } from "./web136";
import { web137En } from "./web137";
import { brw154En } from "./brw154";
import { brw157En } from "./brw157";
import { brw158En } from "./brw158";
import { des144En } from "./des144";
import { cnv169En } from "./cnv169";
import { tool173En } from "./tool173";
import { chip218En } from "./chip218";
import { rel220En } from "./rel220";
import { img203En } from "./img203";
import { img209En } from "./img209";
import { polish212En } from "./polish212";
import { polish176En } from "./polish176";
import { des145En } from "./des145";
import { des146En } from "./des146";
import { des149En } from "./des149";
import { talk120En } from "./talk120";
import { talk121En } from "./talk121";
import { talk122En } from "./talk122";
import { conn120En } from "./conn120";
import { conn169En } from "./conn169";
import { conn252En } from "./conn252";
import { conn140En } from "./conn140";
import { polish175En } from "./polish175";
import { conn141En } from "./conn141";
import { polish083En } from "./polish083";
import { panel090En } from "./panel090";
import { panel091En } from "./panel091";
import { panel092En } from "./panel092";
import { polish084En } from "./polish084";
import { polish085En } from "./polish085";
import { role187En } from "./role187";
import { role198En } from "./role198";
import { role204En } from "./role204";
import { polish087En } from "./polish087";
import { chat096En } from "./chat096";
import { panel093En } from "./panel093";
import { chat097En } from "./chat097";
import { panel094En } from "./panel094";
import { chat098En } from "./chat098";
import { chat099En } from "./chat099";
import { chat100En } from "./chat100";
import { chat101En } from "./chat101";
import { link105En } from "./link105";
import { link107En } from "./link107";
import { polish243En } from "./polish243";
import { polish244En } from "./polish244";

// English dictionary. Same keys as ru.ts except plural suffixes, which follow English rules
// (_one, _other); the type below allows that by making the Russian-only suffixes optional.
type PluralFree<T> = {
  [K in keyof T as K extends `${string}_${"few" | "many"}` ? never : K]: T[K] extends string ? string : PluralFree<T[K]>;
};

export const en: PluralFree<Dictionary> = {
  window: {
    title: "Code Gremlin",
  },
  ...settingsEn,
  ...sidebarEn,
  ...gui015En,
  ...polish065En,
  ...chip027En,
  ...chips025En,
  ...chipsEn,
  ...gui033En,
  ...cli234En,
  ...cli237En,
  ...permissionsEn,
  ...mcp052En,
  ...conn040En,
  ...mcp051En,
  ...mcp055En,
  ...mcp181En,
  ...mcp182En,
  ...mcp184En,
  ...compactionEn,
  ...compact060En,
  ...compact063En,
  ...polish068En,
  ...polish088En,
  ...polish066En,
  ...polish079En,
  ...polish080En,
  ...polish081En,
  ...polish109En,
  ...polish113En,
  ...polish117En,
  ...rel129En,
  ...mem130En,
  ...web136En,
  ...web137En,
  ...brw154En,
  ...brw157En,
  ...brw158En,
  ...des144En,
  ...cnv169En,
  ...tool173En,
  ...chip218En,
  ...rel220En,
  ...img203En,
  ...img209En,
  ...polish212En,
  ...polish176En,
  ...des145En,
  ...des146En,
  ...des149En,
  ...talk120En,
  ...talk121En,
  ...talk122En,
  ...conn120En,
  ...conn169En,
  ...conn252En,
  ...conn140En,
  ...polish175En,
  ...conn141En,
  ...polish083En,
  ...panel090En,
  ...panel091En,
  ...panel092En,
  ...polish084En,
  ...polish085En,
  ...role187En,
  ...role198En,
  ...role204En,
  ...polish087En,
  ...chat096En,
  ...panel093En,
  ...chat097En,
  ...panel094En,
  ...chat098En,
  ...chat099En,
  ...chat100En,
  ...chat101En,
  ...link105En,
  ...link107En,
  ...polish243En,
  ...polish244En,
  chat: {
    newSessionTitle: "New session",
  },
  transcript: {
    waiting: "The model sees it after the current reply",
    code: {
      copy: "Copy",
      copied: "Copied",
    },
    tool: {
      running: "running · {{seconds}} s",
      exitCode: "code {{code}}",
      done: "Done",
      failed: "Failed",
    },
    thinking: {
      done: "Reasoning",
      live: "Reasoning",
    },
    turnError: {
      title: "Turn interrupted",
      body: {
        llm_unreachable: "The model server {{url}} does not respond, the turn stopped",
        llm_error: "The model server returned an error, the turn stopped",
        internal: "Internal daemon error, the turn stopped",
        save_failed: "Could not save the session to disk",
        context_overflow: "The request did not fit the model's window; the turn stopped",
        shutting_down: "The daemon is shutting down, the turn stopped",
        other: "The turn stopped because of an error",
      },
    },
    footnotes: {
      label: "Footnotes",
      back: "Back to content",
    },
    openError: "Could not open the session",
    stopped: "Turn stopped",
  },
  composer: {
    placeholder: "Reply or give a task",
    placeholderRunning: "↵ send, ⌘↵ queue",
    placeholderNew: "Describe the task",
    placeholderOffline: "Sending is unavailable while there is no connection to the daemon",
    attach: "Attachments",
    send: "Send",
    stop: "Stop",
    start: "Start",
    pickModel: "Choose model",
    pickFolder: "Choose folder",
    connectionOffline: "{{connection}} · offline",
    mode: {
      ask: "Ask",
      auto: "Auto",
      bypass: "Bypass",
    },
    queue: {
      count_one: "{{count}} message queued",
      count_other: "{{count}} messages queued",
      sendNow: "Send now",
      edit: "Edit",
      remove: "Remove from queue",
      staleAnswer: "An answer to an earlier turn summary question: it will not go by itself",
    },
  },
  modelMenu: {
    context: "{{value}}k",
    loaded: "loaded",
    serverOff: "server off",
    rediscover: "Find servers again",
    addConnection: "Add connection",
    offHintLlama: "Turn on the server in llama.app and its models will show up here",
    offHint: "Start the server at {{address}} and its models will show up here",
    noModels: "The server lists no models",
    noKey: "no key",
    needsKey: "key needed",
    notAnswering: "not answering",
    checking: "Checking the server…",
    hints: {
      lmstudio_server_off: "Turn on the server in LM Studio and its models will show up here",
      auth_required: "The server asks for a key: set it in the connection's settings",
      noKey: "Set the key in the connection's settings and its models will show up here",
      cloudOff: "The provider does not answer. Check the network and the connection's address",
      found: "Server found. Add a connection to pick its models",
    },
  },
  newSession: {
    title: "New session in {{project}}",
    project: "Project",
    model: "Model",
    permissions: "Permissions",
    emptyChat: "Choose a model and describe the task",
    needsFolder: "Choose a project folder",
    hintLoaded: "Loaded, context {{size}}",
    hintNotLoaded: "Not loaded, context {{size}}",
    hintOffline: "The server does not answer",
    hintContext: "Context {{size}}",
    errors: {
      noModel: "The model server lists no models",
      notConnected: "No connection to the daemon",
      connectionLost: "The connection to the daemon dropped; the session may not have been created",
      llmUnreachable: "The model server does not answer",
      shuttingDown: "The daemon is stopping",
      other: "Could not create the session ({{code}})",
    },
  },
  common: {
    sessions_one: "{{count}} session",
    sessions_other: "{{count}} sessions",
  },
};
