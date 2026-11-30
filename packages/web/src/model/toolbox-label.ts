import { basename, dirname } from "node:path";
import { expandPath, type RegistryEntry } from "hmcp-core";

/**
 * The name a person reads for a toolbox when nobody typed one.
 *
 * A toolbox added from a settings file with the label left empty used to be
 * titled with the file's full path, so a card read
 * "/Users/…/gateways/main/gateway.yaml settings". The toolbox already has a
 * name of its own, and its folder is usually named after it, so the title is
 * taken from those and the path stays a detail.
 */

/** "work-tools" -> "Work tools", "main" -> "Main". */
export function nameInWords(name: string): string {
  const t = name.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return t ? t[0]!.toUpperCase() + t.slice(1) : "";
}

/*
 * `hmcp-gateway` is what the gateway config schema fills in when `name:` is
 * left out, so it says nothing about this toolbox; the folder says more.
 */
const SCHEMA_DEFAULT_NAME = "hmcp-gateway";

/** From the config's `name:` when it has one, else from the folder holding gateway.yaml. */
export function defaultToolboxLabel(configPath: string, configName?: string): string {
  const own = configName && configName !== SCHEMA_DEFAULT_NAME ? nameInWords(configName) : "";
  if (own) return own;
  // A leading dot is dropped so a folder like ".work" does not read as ". work".
  return nameInWords(basename(dirname(expandPath(configPath))).replace(/^\.+/, "")) || "Toolbox";
}

/**
 * The label to show for a registry entry.
 *
 * Entries saved before this fix hold their path as their label. They are
 * shown under the derived name instead, without rewriting servers.json: the
 * file stays exactly as it was, and a label someone typed is never replaced.
 */
export function toolboxLabel(entry: RegistryEntry, configName?: string): string {
  const label = entry.label.trim();
  if (label && label !== entry.config_path.trim()) return entry.label;
  return defaultToolboxLabel(entry.config_path, configName);
}
