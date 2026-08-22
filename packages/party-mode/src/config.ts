import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, parse } from "node:path";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  parseFrontmatter,
} from "@earendil-works/pi-coding-agent";

export type PartyMode = "session" | "auto" | "subagent" | "agent-team";
export type PersonaSource = "user" | "project" | "custom" | "builtin";

export interface Persona {
  id: string;
  name: string;
  role: string;
  voice?: string;
  color?: string;
  source?: PersonaSource;
}

/** ANSI foreground codes for the persona colors accepted in configuration. */
export const PERSONA_COLOR_CODES: Record<string, string> = {
  red: "31",
  green: "32",
  yellow: "33",
  blue: "34",
  magenta: "35",
  cyan: "36",
  "bright-red": "91",
  "bright-green": "92",
  "bright-yellow": "93",
  "bright-blue": "94",
  "bright-magenta": "95",
  "bright-cyan": "96",
};

export function personaColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim().toLowerCase();
  return PERSONA_COLOR_CODES[name] ? name : undefined;
}

export interface Party {
  id: string;
  description: string;
  members: Persona[];
  scene?: string;
  openCast?: boolean;
}

export interface ConfigParty {
  description?: string;
  scene?: string;
  openCast?: boolean;
  members?: Array<string | Persona>;
}

export interface PartyConfig {
  defaultParty?: string;
  defaultMode?: PartyMode;
  memory?: boolean;
  parties?: Record<string, ConfigParty>;
}

export type ConfigDiagnosticCode =
  | "invalid-json"
  | "invalid-config"
  | "invalid-party"
  | "invalid-member"
  | "invalid-persona"
  | "unresolved-persona"
  | "read-error";

export interface ConfigDiagnostic {
  code: ConfigDiagnosticCode;
  message: string;
  path: string;
  source?: string;
}

export interface ConfigResult<T> {
  value: T;
  diagnostics: ConfigDiagnostic[];
}

export interface LoadedPartyConfiguration {
  config: PartyConfig;
  personas: Persona[];
  parties: Record<string, Party>;
  diagnostics: ConfigDiagnostic[];
  globalConfigPath: string;
  projectConfigPath?: string;
}

const MODES = new Set<PartyMode>(["session", "auto", "subagent", "agent-team"]);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function diagnostic(
  diagnostics: ConfigDiagnostic[],
  code: ConfigDiagnosticCode,
  path: string,
  message: string,
  source?: string,
): void {
  diagnostics.push({ code, path, message, ...(source ? { source } : {}) });
}

export function personaId(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function normalizePersona(
  input: unknown,
  path = "persona",
  source = "config",
): ConfigResult<Persona | undefined> {
  const diagnostics: ConfigDiagnostic[] = [];
  if (!isRecord(input)) {
    diagnostic(diagnostics, "invalid-member", path, "Custom persona must be an object.", source);
    return { value: undefined, diagnostics };
  }
  if (!nonEmptyString(input.name)) {
    diagnostic(diagnostics, "invalid-persona", `${path}.name`, "Custom persona requires a non-empty name.", source);
    return { value: undefined, diagnostics };
  }
  if (!nonEmptyString(input.role)) {
    diagnostic(diagnostics, "invalid-persona", `${path}.role`, "Custom persona requires a non-empty role.", source);
    return { value: undefined, diagnostics };
  }
  const id = nonEmptyString(input.id) ? personaId(input.id) : personaId(input.name);
  if (!id) {
    diagnostic(diagnostics, "invalid-persona", `${path}.id`, "Custom persona requires an id containing letters or numbers.", source);
    return { value: undefined, diagnostics };
  }
  const value: Persona = {
    id,
    name: input.name.trim(),
    role: input.role.trim(),
    source: "custom",
  };
  if (nonEmptyString(input.voice)) value.voice = input.voice.trim();
  else if (input.voice !== undefined) {
    diagnostic(diagnostics, "invalid-persona", `${path}.voice`, "Persona voice must be a non-empty string; it was ignored.", source);
  }
  const color = personaColor(input.color);
  if (color) value.color = color;
  else if (input.color !== undefined) {
    diagnostic(diagnostics, "invalid-persona", `${path}.color`, `color must be one of: ${Object.keys(PERSONA_COLOR_CODES).join(", ")}; it was ignored.`, source);
  }
  return { value, diagnostics };
}

export function validatePartyConfig(input: unknown, source = "config"): ConfigResult<PartyConfig> {
  const diagnostics: ConfigDiagnostic[] = [];
  const config: PartyConfig = {};
  if (!isRecord(input)) {
    diagnostic(diagnostics, "invalid-config", "$", "Configuration must be a JSON object.", source);
    return { value: config, diagnostics };
  }

  if (nonEmptyString(input.defaultParty)) config.defaultParty = input.defaultParty.trim();
  else if (input.defaultParty !== undefined) diagnostic(diagnostics, "invalid-config", "$.defaultParty", "defaultParty must be a non-empty string.", source);
  if (typeof input.defaultMode === "string" && MODES.has(input.defaultMode as PartyMode)) config.defaultMode = input.defaultMode as PartyMode;
  else if (input.defaultMode !== undefined) diagnostic(diagnostics, "invalid-config", "$.defaultMode", "defaultMode is not supported.", source);
  if (typeof input.memory === "boolean") config.memory = input.memory;
  else if (input.memory !== undefined) diagnostic(diagnostics, "invalid-config", "$.memory", "memory must be a boolean.", source);

  if (input.parties === undefined) return { value: config, diagnostics };
  if (!isRecord(input.parties)) {
    diagnostic(diagnostics, "invalid-config", "$.parties", "parties must be an object.", source);
    return { value: config, diagnostics };
  }

  const parties: Record<string, ConfigParty> = Object.create(null);
  for (const [rawId, rawParty] of Object.entries(input.parties)) {
    const id = rawId.trim();
    const partyPath = `$.parties.${rawId}`;
    if (!id || !isRecord(rawParty)) {
      diagnostic(diagnostics, "invalid-party", partyPath, "Party must have a non-empty id and an object definition.", source);
      continue;
    }
    const party: ConfigParty = {};
    if (nonEmptyString(rawParty.description)) party.description = rawParty.description.trim();
    else if (rawParty.description !== undefined) diagnostic(diagnostics, "invalid-party", `${partyPath}.description`, "description must be a non-empty string.", source);
    if (nonEmptyString(rawParty.scene)) party.scene = rawParty.scene.trim();
    else if (rawParty.scene !== undefined) diagnostic(diagnostics, "invalid-party", `${partyPath}.scene`, "scene must be a non-empty string.", source);
    if (typeof rawParty.openCast === "boolean") party.openCast = rawParty.openCast;
    else if (rawParty.openCast !== undefined) diagnostic(diagnostics, "invalid-party", `${partyPath}.openCast`, "openCast must be a boolean.", source);

    if (rawParty.members === undefined) party.members = [];
    else if (!Array.isArray(rawParty.members)) {
      party.members = [];
      diagnostic(diagnostics, "invalid-party", `${partyPath}.members`, "members must be an array.", source);
    } else {
      party.members = [];
      rawParty.members.forEach((member, index) => {
        const memberPath = `${partyPath}.members[${index}]`;
        if (nonEmptyString(member)) party.members!.push(member.trim());
        else if (typeof member === "string") diagnostic(diagnostics, "invalid-member", memberPath, "Persona reference must not be empty.", source);
        else {
          const normalized = normalizePersona(member, memberPath, source);
          diagnostics.push(...normalized.diagnostics);
          if (normalized.value) party.members!.push(normalized.value);
        }
      });
    }
    parties[id] = party;
  }
  config.parties = parties;
  return { value: config, diagnostics };
}

export function parsePartyConfig(text: string, source = "config"): ConfigResult<PartyConfig> {
  try {
    return validatePartyConfig(JSON.parse(text) as unknown, source);
  } catch (error) {
    return {
      value: {},
      diagnostics: [{ code: "invalid-json", path: "$", source, message: error instanceof Error ? error.message : "Invalid JSON." }],
    };
  }
}

export function nearestPiPath(cwd: string, suffix: string): string | undefined {
  let current = cwd;
  while (true) {
    const candidate = join(current, CONFIG_DIR_NAME, suffix);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function readPartyConfig(path: string): ConfigResult<PartyConfig> {
  try {
    return parsePartyConfig(readFileSync(path, "utf8"), path);
  } catch (error) {
    return {
      value: {},
      diagnostics: [{ code: "read-error", path: "$", source: path, message: error instanceof Error ? error.message : "Could not read configuration." }],
    };
  }
}

export function readMergedPartyConfig(cwd: string, trusted: boolean): ConfigResult<PartyConfig> & { globalPath: string; projectPath?: string } {
  const globalPath = join(getAgentDir(), "party-mode.json");
  const projectPath = trusted ? nearestPiPath(cwd, "party-mode.json") : undefined;
  const global = existsSync(globalPath) ? readPartyConfig(globalPath) : { value: {}, diagnostics: [] };
  const project = projectPath ? readPartyConfig(projectPath) : { value: {}, diagnostics: [] };
  return {
    value: {
      ...global.value,
      ...project.value,
      parties: { ...(global.value.parties ?? {}), ...(project.value.parties ?? {}) },
    },
    diagnostics: [...global.diagnostics, ...project.diagnostics],
    globalPath,
    ...(projectPath ? { projectPath } : {}),
  };
}

export function discoverPersonas(cwd: string, trusted: boolean): ConfigResult<Persona[]> {
  const diagnostics: ConfigDiagnostic[] = [];
  const roots: Array<{ path: string; source: "user" | "project" }> = [
    { path: join(getAgentDir(), "agents"), source: "user" },
  ];
  const projectPath = trusted ? nearestPiPath(cwd, "agents") : undefined;
  if (projectPath) roots.push({ path: projectPath, source: "project" });
  const personas = new Map<string, Persona>();

  for (const root of roots) {
    if (!existsSync(root.path)) continue;
    let files: string[];
    try { files = readdirSync(root.path); }
    catch (error) {
      diagnostic(diagnostics, "read-error", root.path, error instanceof Error ? error.message : "Could not read persona directory.", root.path);
      continue;
    }
    for (const file of files) {
      if (extname(file) !== ".md") continue;
      const path = join(root.path, file);
      try {
        const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(readFileSync(path, "utf8"));
        if (!nonEmptyString(frontmatter.name)) {
          diagnostic(diagnostics, "invalid-persona", `${path}:name`, "Persona frontmatter requires a non-empty name.", path);
          continue;
        }
        const id = parse(file).name;
        const color = personaColor(frontmatter.color);
        if (!color && frontmatter.color !== undefined) {
          diagnostic(diagnostics, "invalid-persona", `${path}:color`, `color must be one of: ${Object.keys(PERSONA_COLOR_CODES).join(", ")}; it was ignored.`, path);
        }
        personas.set(id, {
          id,
          name: frontmatter.name.trim(),
          role: nonEmptyString(frontmatter.description) ? frontmatter.description.trim() : "Specialist participant",
          ...(body.trim() ? { voice: body.trim() } : {}),
          ...(color ? { color } : {}),
          source: root.source,
        });
      } catch (error) {
        diagnostic(diagnostics, "invalid-persona", path, error instanceof Error ? error.message : "Could not parse persona.", path);
      }
    }
  }
  return { value: [...personas.values()], diagnostics };
}

export function resolveParties(config: PartyConfig, discovered: readonly Persona[]): ConfigResult<Record<string, Party>> {
  const diagnostics: ConfigDiagnostic[] = [];
  const parties: Record<string, Party> = Object.create(null);
  const byId = new Map(discovered.map((persona) => [persona.id, persona]));
  if (discovered.length) parties.installed = { id: "installed", description: "All discovered Pi personas", members: [...discovered] };

  for (const [id, definition] of Object.entries(config.parties ?? {})) {
    const members: Persona[] = [];
    for (const [index, member] of (definition.members ?? []).entries()) {
      if (typeof member === "string") {
        const resolved = byId.get(member);
        if (resolved) members.push(resolved);
        else diagnostic(diagnostics, "unresolved-persona", `$.parties.${id}.members[${index}]`, `No discovered persona has id '${member}'.`);
      } else if (isRecord(member) && nonEmptyString(member.id) && nonEmptyString(member.name) && nonEmptyString(member.role)) {
        members.push({ id: member.id, name: member.name, role: member.role, ...(member.voice ? { voice: member.voice } : {}), ...(personaColor(member.color) ? { color: personaColor(member.color) } : {}), source: "custom" });
      } else {
        diagnostic(diagnostics, "invalid-member", `$.parties.${id}.members[${index}]`, "Invalid normalized persona was ignored.");
      }
    }
    parties[id] = {
      id,
      description: definition.description ?? "Custom discussion group",
      members,
      ...(definition.scene ? { scene: definition.scene } : {}),
      ...(definition.openCast !== undefined ? { openCast: definition.openCast } : {}),
    };
  }
  return { value: parties, diagnostics };
}

export function loadPartyConfiguration(cwd: string, trusted: boolean): LoadedPartyConfiguration {
  const config = readMergedPartyConfig(cwd, trusted);
  const personas = discoverPersonas(cwd, trusted);
  const parties = resolveParties(config.value, personas.value);
  return {
    config: config.value,
    personas: personas.value,
    parties: parties.value,
    diagnostics: [...config.diagnostics, ...personas.diagnostics, ...parties.diagnostics],
    globalConfigPath: config.globalPath,
    ...(config.projectPath ? { projectConfigPath: config.projectPath } : {}),
  };
}
