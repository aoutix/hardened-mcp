import { createElement, type ReactNode } from "react";
/**
 * The two marks a catalog guide may use, **bold** and `code`, split into
 * pieces React can render as elements. Guide text comes from catalog files and,
 * for registry entries, from strangers, so it is never handed to the browser as
 * HTML: anything that is not one of these two marks stays plain text.
 */
export type InlinePiece = { kind: "text" | "bold" | "code"; text: string };

export function parseInline(text: string): InlinePiece[] {
  const out: InlinePiece[] = [];
  // `code` first: a backtick span may contain asterisks that are not bold.
  const re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push({ kind: "text", text: text.slice(last, m.index) });
    out.push(m[1] !== undefined ? { kind: "code", text: m[1] } : { kind: "bold", text: m[2]! });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

/** Paragraphs of a guide step: blank lines separate them. */
export function paragraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * A folder path as breadcrumbs, each with the path it opens. Works for
 * "/Users/me/x" and "C:\Users\me\x" alike, since the console may run on either.
 */
export function pathCrumbs(path: string): { label: string; path: string }[] {
  const win = /^[A-Za-z]:[\\/]/.test(path) || path.includes("\\");
  const sep = win ? "\\" : "/";
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const out: { label: string; path: string }[] = [];
  if (!win) out.push({ label: "/", path: "/" });
  let acc = win ? "" : "";
  for (const [i, p] of parts.entries()) {
    acc = win ? (i === 0 ? `${p}${sep}` : `${acc.replace(/[\\]+$/, "")}${sep}${p}`) : `${acc}/${p}`;
    out.push({ label: p, path: acc });
  }
  return out;
}

/**
 * A tool name with a line-break chance after each run of underscores, so
 * `read_multiple_files` wraps as "read_multiple_ / files" and not as
 * "read_multiple_file / s" (UT3, UT4). Pair with `break-normal`.
 */
export function breakAtUnderscores(name: string): ReactNode {
  const parts = name.split(/(?<=_)(?!_)/);
  if (parts.length === 1) return name;
  return parts.map((p, i) => (i < parts.length - 1 ? [p, createElement("wbr", { key: i })] : p));
}
