import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  loadPartyConfiguration,
  PERSONA_COLOR_CODES,
  type ConfigDiagnostic,
  type Party,
  type PartyConfig,
  type PartyMode,
  type Persona,
} from "./config.ts";
import { executePartyRouting } from "./execution.ts";
import { createPartyMemory, type PartyMemorySnapshot } from "./memory.ts";

interface PartyState {
  enabled: boolean;
  partyId: string;
  mode: PartyMode;
  nonInteractive: boolean;
  opening: boolean;
  memory?: PartyMemorySnapshot;
}

export interface PartyArgs {
  action: "run" | "off" | "status" | "list";
  party?: string;
  mode?: PartyMode;
  nonInteractive: boolean;
  topic: string;
}

const ENTRY_TYPE = "party-mode-state";
const MODES = new Set<PartyMode>(["session", "auto", "subagent", "agent-team"]);

const BUILTIN_PARTIES: Record<string, Party> = {
  core: {
    id: "core",
    description: "A general product and engineering room",
    members: [
      { id: "builder", name: "Builder", role: "Turns ideas into the smallest sound implementation", source: "builtin" },
      { id: "skeptic", name: "Skeptic", role: "Tests assumptions, hazards, and failure cases", source: "builtin" },
      { id: "steward", name: "Steward", role: "Protects users, clarity, and long-term maintainability", source: "builtin" },
    ],
  },
  "bmad-code": {
    id: "bmad-code",
    description: "The default BMAD Method software-delivery roster",
    members: [
      { id: "analyst", name: "Mary", role: "Clarifies the problem, evidence, market context, and business constraints", source: "builtin" },
      { id: "pm", name: "John", role: "Shapes product outcomes, priorities, scope, and acceptance criteria", source: "builtin" },
      { id: "architect", name: "Winston", role: "Designs system boundaries, technical direction, and implementation readiness", source: "builtin" },
      { id: "dev", name: "Amelia", role: "Drives practical implementation, testing, and code quality", source: "builtin" },
      { id: "ux", name: "Sally", role: "Represents interaction design, usability, and the user's experience", source: "builtin" },
    ],
  },
  review: {
    id: "review",
    description: "An adversarial code and design review room",
    members: [
      { id: "correctness", name: "Verifier", role: "Looks for concrete correctness failures", source: "builtin" },
      { id: "security", name: "Sentinel", role: "Examines trust boundaries and abuse paths", source: "builtin" },
      { id: "simplicity", name: "Reducer", role: "Challenges unnecessary machinery and maintenance cost", source: "builtin" },
    ],
  },
  discovery: {
    id: "discovery",
    description: "A room for exploration under real constraints",
    openCast: true,
    members: [
      { id: "explorer", name: "Explorer", role: "Finds overlooked options and reframes the problem", source: "builtin" },
      { id: "grounder", name: "Grounder", role: "Connects proposals to evidence, constraints, and users", source: "builtin" },
      { id: "questioner", name: "Questioner", role: "Finds the unanswered question that changes the direction", source: "builtin" },
    ],
  },
};

const SPEAKER_PALETTE = ["cyan", "magenta", "yellow", "green", "blue", "red"];
const SPEAKER_LINE = /^(\s*(?:[-*>]\s+)?(?:#{1,4}\s+)?)\*\*([^*\n]{1,80}?)\*\*(:?)/;
const LABEL_DECORATIONS = /[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu;

export function speakerColorMap(parties: Record<string, Party>): Map<string, string> {
  const map = new Map<string, string>();
  for (const party of Object.values(parties)) {
    party.members.forEach((member, index) => {
      const key = member.name.trim().toLowerCase();
      if (!map.has(key)) map.set(key, PERSONA_COLOR_CODES[member.color ?? ""] ?? PERSONA_COLOR_CODES[SPEAKER_PALETTE[index % SPEAKER_PALETTE.length]]);
    });
  }
  return map;
}

export function transformSpeakerLines(markdown: string, colors: ReadonlyMap<string, string>): string {
  if (colors.size === 0 || !markdown.includes("**")) return markdown;
  return markdown.split("\n").map((line) => {
    const match = SPEAKER_LINE.exec(line);
    if (!match) return line;
    const content = match[2];
    const separator = content.search(/[:—–(]/);
    const name = (separator === -1 ? content : content.slice(0, separator)).replace(LABEL_DECORATIONS, "").replace(/\s+/g, " ").trim();
    const code = colors.get(name.toLowerCase());
    if (!code) return line;
    const restRaw = separator === -1 ? "" : content.slice(separator).trim();
    const rest = !restRaw || restRaw.startsWith(":") ? restRaw : ` ${restRaw}`;
    return `${match[1]}**\x1b[${code}m${name}\x1b[39m${rest}**${match[3]}${line.slice(match[0].length)}`;
  }).join("\n");
}

function tokenize(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (const char of raw.trim()) {
    if (escaped) {
      current += char;
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (/\s/.test(char)) {
      if (current) tokens.push(current);
      current = "";
    } else current += char;
  }
  if (quote) throw new Error("Unclosed quote.");
  if (escaped) current += "\\";
  if (current) tokens.push(current);
  return tokens;
}

export function parsePartyArgs(raw: string): PartyArgs {
  const tokens = tokenize(raw);
  const head = tokens[0]?.toLowerCase();
  if (head === "off" || head === "status") return { action: head, nonInteractive: false, topic: "" };

  let party: string | undefined;
  let mode: PartyMode | undefined;
  let nonInteractive = false;
  let list = false;
  const topic: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--list-groups") list = true;
    else if (token === "--subagents") mode = "subagent";
    else if (token === "--party" || token === "--group") {
      const value = tokens[++i];
      if (!value) throw new Error(`${token} requires a group id.`);
      party = value;
    } else if (token === "--mode") {
      const value = tokens[++i] as PartyMode | undefined;
      if (!value || !MODES.has(value)) throw new Error("--mode must be session, auto, subagent, or agent-team.");
      mode = value;
    } else if (token === "--non-interactive") nonInteractive = true;
    else if (token.startsWith("--")) throw new Error(`Unknown option: ${token}`);
    else topic.push(token);
  }
  return { action: list ? "list" : "run", party, mode, nonInteractive, topic: topic.join(" ") };
}

function formatPartyList(parties: Record<string, Party>): string {
  return Object.values(parties)
    .map((party) => `${party.id}: ${party.description} [${party.members.map((member) => member.name).join(", ") || "open cast"}]`)
    .join("\n");
}

function formatDiagnostics(diagnostics: ConfigDiagnostic[]): string {
  return diagnostics.map((item) => `${item.path}: ${item.message}`).join("\n");
}

function assistantText(message: unknown): string {
  if (!message || typeof message !== "object" || (message as { role?: unknown }).role !== "assistant") return "";
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } => Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string"))
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function partyPrompt(party: Party, state: PartyState, notes: readonly string[]): string {
  const roster = party.members
    .map((member) => `- ${member.name} — ${member.role}${member.voice ? `\n  Character guidance: ${member.voice}` : ""}`)
    .join("\n");
  const memory = notes.length ? `\nPrior room notes:\n${notes.map((item) => `- ${item}`).join("\n")}` : "";
  const finish = state.nonInteractive
    ? "This is a one-run discussion: pursue the topic to a useful stopping point, then give a concise readout and return to normal response style."
    : "This room remains active across prompts. Treat the opening topic as the start of an exchange, not an instruction to close the room after one answer.";
  const opening = state.opening
    ? "This is the room's opening beat. Before addressing the topic, let each roster member introduce themselves in their own voice with their name, what they bring to the room, and a brief reaction to another member. Keep it conversational rather than a roll call. End by inviting the user in if no topic was supplied."
    : "";

  return `PARTY MODE is active. Facilitate one lively, useful conversation among the selected participants and the user.

Group: ${party.id} — ${party.description}
${party.scene ? `Setting: ${party.scene}\n` : ""}Participants:\n${roster || "Choose a small cast whose expertise fits the topic."}
${party.openCast ? "You may introduce a new specialist when the current cast lacks an essential perspective; vary the cast as the topic changes." : ""}
Execution route: ${state.mode}.
${finish}
${opening}${memory}

Facilitation rules:
- Render one continuous exchange as **Name:** turns, labelling speakers with the plain name only — never add emoji, icons, or other decorations to speaker labels. Participants should answer, challenge, and build on one another rather than submit separate reports.
- Give the floor to whoever has something consequential to add. Do not enforce equal participation or make every participant speak every round.
- Make each voice recognizable through priorities, reasoning habits, and phrasing. Keep turns compact unless depth earns its space.
- Preserve genuine disagreement. Do not manufacture hostility, and do not erase a real tradeoff merely to produce consensus.
- Let the collision reveal an option, risk, experiment, or framing that a generic single answer would probably miss.
- Include the user as a participant: address them directly and ask for a decision when the unresolved point belongs to them.
- Carry forward commitments, tensions, alliances, and useful callbacks from earlier turns.
- Avoid repetitive summaries. Provide takeaways only when requested, when the discussion ends, or when they unlock the next action.
- Remain accurate and task-focused. The conversational form must improve the result rather than become empty performance.
- If the user indicates they are done, close with the strongest conclusions and next steps, then stop using the multi-speaker format.`;
}

function executionContext(party: Party, notes: readonly string[]): string {
  return [
    party.description,
    party.scene ? `Setting: ${party.scene}` : "",
    notes.length ? `Prior notes:\n${notes.map((note) => `- ${note}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

export default function (pi: ExtensionAPI) {
  let state: PartyState = { enabled: false, partyId: "core", mode: "session", nonInteractive: false, opening: false };
  let parties: Record<string, Party> = { ...BUILTIN_PARTIES };
  let config: PartyConfig = {};
  let capturePartyId: string | undefined;
  let speakerColors = speakerColorMap(parties);
  const memory = createPartyMemory();

  const save = () => pi.appendEntry(ENTRY_TYPE, { ...state, memory: memory.snapshot() });

  pi.registerMarkdownTransformer((markdown) => transformSpeakerLines(markdown, speakerColors));

  pi.on("session_start", (_event, ctx) => {
    const loaded = loadPartyConfiguration(ctx.cwd, ctx.isProjectTrusted());
    config = loaded.config;
    parties = { ...BUILTIN_PARTIES, ...loaded.parties };
    speakerColors = speakerColorMap(parties);
    state = {
      enabled: false,
      partyId: config.defaultParty && parties[config.defaultParty] ? config.defaultParty : parties.installed ? "installed" : "core",
      mode: config.defaultMode ?? "session",
      nonInteractive: false,
      opening: false,
    };
    memory.clear();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
      const data = entry.data as Partial<PartyState> | undefined;
      if (!data || typeof data.enabled !== "boolean" || !data.partyId || !parties[data.partyId]) continue;
      state = {
        enabled: data.enabled,
        partyId: data.partyId,
        mode: data.mode && MODES.has(data.mode) ? data.mode : "session",
        nonInteractive: Boolean(data.nonInteractive),
        opening: Boolean(data.opening),
      };
      memory.restore(data.memory);
    }
    if (ctx.hasUI && loaded.diagnostics.length) ctx.ui.notify(`Party Mode configuration warnings:\n${formatDiagnostics(loaded.diagnostics)}`, "warning");
    if (ctx.hasUI && state.enabled) ctx.ui.setStatus("party-mode", `party:${state.partyId}/${state.mode}`);
  });

  pi.on("before_agent_start", (event) => {
    if (!state.enabled) return;
    const party = parties[state.partyId];
    if (!party) return;
    capturePartyId = config.memory ? party.id : undefined;
    const addition = partyPrompt(party, state, memory.get(party.id));
    if (state.opening || state.nonInteractive) {
      state = {
        ...state,
        enabled: state.nonInteractive ? false : state.enabled,
        nonInteractive: false,
        opening: false,
      };
      save();
    }
    return { systemPrompt: `${event.systemPrompt}\n\n${addition}` };
  });

  pi.on("message_end", (event) => {
    if (!capturePartyId || !config.memory) return;
    const text = assistantText(event.message);
    if (!text || !memory.ingest({ partyId: capturePartyId, text, enabled: true })) return;
    save();
    capturePartyId = undefined;
  });

  pi.on("agent_settled", (_event, ctx) => {
    capturePartyId = undefined;
    if (!state.enabled && ctx.hasUI) ctx.ui.setStatus("party-mode", undefined);
  });

  pi.registerCommand("party-mode", {
    description: "Start or manage a multi-persona discussion",
    getArgumentCompletions: (prefix) => {
      const fixed = [
        { value: "--party ", label: "--party", description: "Select a named group" },
        { value: "--group ", label: "--group", description: "Alias for --party" },
        ...["session", "auto", "subagent", "agent-team"].map((mode) => ({ value: `--mode ${mode}`, label: mode, description: `Use ${mode} execution` })),
        { value: "--list-groups", label: "list groups", description: "Show available groups" },
        { value: "--non-interactive ", label: "non-interactive", description: "Run one topic to a natural close" },
        { value: "off", label: "off", description: "Leave Party Mode" },
        { value: "status", label: "status", description: "Show current group and mode" },
      ];
      const groups = Object.values(parties).map((party) => ({ value: `--party ${party.id}`, label: party.id, description: party.description }));
      const matches = [...fixed, ...groups].filter((item) => item.value.startsWith(prefix));
      return matches.length ? matches : null;
    },
    handler: async (args, ctx) => {
      let parsed: PartyArgs;
      try {
        parsed = parsePartyArgs(args);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
        return;
      }
      if (parsed.action === "list") {
        ctx.ui.notify(formatPartyList(parties), "info");
        return;
      }
      if (parsed.action === "status") {
        ctx.ui.notify(state.enabled ? `Party Mode active: ${state.partyId}, mode ${state.mode}` : `Party Mode is off. Next defaults: ${state.partyId}, mode ${state.mode}.`, "info");
        return;
      }
      if (parsed.action === "off") {
        state = { ...state, enabled: false, nonInteractive: false, opening: false };
        save();
        if (ctx.hasUI) {
          ctx.ui.setStatus("party-mode", undefined);
          ctx.ui.notify("Party Mode ended.", "info");
        }
        return;
      }

      const partyId = parsed.party ?? state.partyId;
      const party = parties[partyId];
      if (!party) {
        ctx.ui.notify(`Unknown group: ${partyId}\n\nAvailable groups:\n${formatPartyList(parties)}`, "warning");
        return;
      }
      const opening = !state.enabled || partyId !== state.partyId;
      state = {
        ...state,
        enabled: true,
        partyId,
        mode: parsed.mode ?? state.mode,
        nonInteractive: parsed.nonInteractive,
        opening,
      };
      save();
      if (ctx.hasUI) ctx.ui.setStatus("party-mode", `party:${state.partyId}/${state.mode}`);

      const welcome = `${party.description}\nIn the room: ${party.members.map((member) => `${member.name} (${member.role})`).join(", ") || "an adaptive cast"}`;
      const routeTopic = parsed.topic || "The room has just opened. Introduce yourself briefly in character, react to the rest of the cast, and invite the user to choose the first topic.";
      const route = await executePartyRouting(
        {
          mode: state.mode,
          topic: routeTopic,
          participants: party.members as Persona[],
          cwd: ctx.cwd,
          context: executionContext(party, memory.get(party.id)),
        },
        { inline: async () => [] },
      );
      const independent = route.executedRoute === "inline"
        ? ""
        : `\n\nIndependent participant briefs:\n${route.outputs.map((output) => `### ${party.members.find((member) => member.id === output.participantId)?.name ?? output.participantId}\n${output.error ? `[worker error: ${output.error}]\n` : ""}${output.text}`).join("\n\n")}`;
      const kickoff = `${welcome}\n\n${parsed.topic ? `Topic: ${parsed.topic}` : "Open the room with participant introductions."}${independent}`;
      if (parsed.topic) {
        pi.sendUserMessage(kickoff);
      } else {
        pi.sendMessage(
          { customType: "party-mode-kickoff", content: kickoff, display: false },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      }
    },
  });
}
