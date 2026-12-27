import { SEVERITIES, severityRank, type Severity } from "./config.js";
import { bySeverity, type Finding } from "./findings.js";
import type { RunResult, SceneResult } from "./run.js";

export const SUMMARY_MARKER = "<!-- ai-playtester:summary -->";
const MAX_COMMENT_CHARS = 60_000; // GitHub's limit is 65,536
const MAX_FIX_CHARS = 50_000;

export const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "🔴 Critical",
  high: "🟠 High",
  medium: "🟡 Medium",
  low: "🔵 Low",
};
export const STATUS_LABEL: Record<SceneResult["status"], string> = {
  passed: "✅ Passed",
  played: "✅ Played",
  problem: "❌ Problem found",
  incomplete: "⚠️ Partly played",
};

const FOOTER =
  "<sub>Automated playtest by ai-playtester. It only leaves comments: it never approves, blocks or merges. Findings can be wrong; use your judgment.</sub>";

/** Findings quote the game's pages and the model, so neutralize HTML, images, pings and hidden markers. */
export function sanitize(s: string): string {
  return s
    .replace(/</g, "&lt;")
    .replace(/!\[/g, "!\\[")
    .replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, "$1@\u200b");
}

const oneLine = (s: string) => sanitize(s.replace(/\s+/g, " ").trim());

/** Multi-line text (server output) goes in a code block long enough that its content can't close it. */
function body(s: string): string {
  const [head, ...rest] = s.trim().split("\n\nLast output:\n");
  if (!rest.length) return sanitize(s.trim());
  const out = rest.join("\n");
  const ticks = "`".repeat(Math.max(2, ...[...out.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
  return `${sanitize(head!)}\n\n${ticks}\n${out}\n${ticks}`;
}

const indent = (s: string, n: number) => s.split("\n").map((l) => (l ? " ".repeat(n) + l : l)).join("\n");

const where = (f: Finding) => [f.scene, ...(f.player === "-" ? [] : [`${f.player} (${f.viewport})`])].map(oneLine).join(" · ");

export interface CommentArgs {
  result: RunResult;
  headSha: string;
  reportUrl: string;
  runUrl: string;
}

export function summaryBody({ result: r, headSha, reportUrl, runUrl }: CommentArgs): string {
  const lines: string[] = [SUMMARY_MARKER, "## AI Playtest", ""];
  const unfinished = r.scenes.filter((s) => s.status === "incomplete").length;
  lines.push(`Played \`${headSha.slice(0, 7)}\` with \`${r.model}\`.${reportUrl ? ` **[Open the report with screenshots](${reportUrl})** (sign in to GitHub first).` : ""}`, "");
  for (const n of r.notes) lines.push(`> ⚠️ ${oneLine(n)}`, "");

  if (!r.findings.length) {
    lines.push(unfinished ? "**No obvious mistakes found, but some flows weren't finished** (see below)." : "**No obvious mistakes found.**", "");
  } else {
    lines.push("| Severity | Findings |", "|---|---|");
    for (const s of SEVERITIES) {
      const n = r.findings.filter((f) => f.severity === s).length;
      if (n) lines.push(`| ${SEVERITY_LABEL[s]} | ${n} |`);
    }
    lines.push("");
    for (const s of SEVERITIES) {
      const group = r.findings.filter((f) => f.severity === s);
      if (!group.length) continue;
      lines.push(`### ${SEVERITY_LABEL[s]} (${group.length})`, "");
      for (const f of group) {
        lines.push(`- **${oneLine(f.title)}** · ${where(f)} · ${f.confidence}%${f.screenshot && reportUrl ? ` · screenshot #${f.id} in the report` : ""}`);
        const detail = [
          `**What happened:** ${body(f.actual)}`,
          `**Expected:** ${sanitize(f.expected)}`,
          ...(f.steps.length ? [`**Steps to reproduce:**\n${f.steps.map((x, i) => `${i + 1}. ${oneLine(x)}`).join("\n")}`] : []),
        ].join("\n\n");
        lines.push("", "  <details><summary>Details</summary>", "", indent(detail, 2), "", "  </details>", "");
      }
    }
  }

  if (r.hidden.length) {
    lines.push(`<details><summary>Less certain (${r.hidden.length}), worth a glance</summary>`, "");
    for (const f of r.hidden) lines.push(`- ${oneLine(f.title)} · ${where(f)} · ${SEVERITY_LABEL[f.severity]} · ${f.confidence}%`);
    lines.push("", "</details>", "");
  }

  const ok = r.scenes.filter((s) => ["passed", "played"].includes(s.status)).length;
  lines.push(`<details${unfinished ? " open" : ""}><summary>What was played (${ok} of ${r.scenes.length} fine)</summary>`, "", "| | Result | Notes |", "|---|---|---|");
  for (const s of r.scenes) lines.push(`| ${oneLine(s.name).replace(/\|/g, "\\|")} | ${STATUS_LABEL[s.status]} | ${oneLine(s.note).replace(/\|/g, "\\|").slice(0, 300)} |`);
  lines.push("", "</details>", "");

  const small: string[] = [];
  if (r.dismissed.length) small.push(`${r.dismissed.length} finding${r.dismissed.length === 1 ? " was" : "s were"} dismissed on a second look${reportUrl ? " (listed in the report)" : ""}.`);
  small.push(`Usage: ${r.usage}.`, `[Run log](${runUrl})`);
  lines.push(`<sub>${small.join(" ")}</sub>`, "", "---", FOOTER);
  return clamp(lines.join("\n"));
}

export function noticeBody(title: string, message: string, headSha?: string, runUrl?: string): string {
  return clamp(
    [
      SUMMARY_MARKER, "## AI Playtest", "", `**${title}**${headSha ? ` (\`${headSha.slice(0, 7)}\`)` : ""}`, "",
      sanitize(message), ...(runUrl ? ["", `[Run log](${runUrl})`] : []), "", "---", FOOTER,
    ].join("\n"),
  );
}

function clamp(s: string): string {
  if (s.length <= MAX_COMMENT_CHARS) return s;
  return `${s.slice(0, MAX_COMMENT_CHARS - 400)}\n\n…\n\n</details>\n\n_Cut off: too long for one comment. The report has everything._\n\n${FOOTER}`;
}

export const selectFixable = (fs: Finding[], min: Severity) => fs.filter((f) => severityRank(f.severity) >= severityRank(min)).sort(bySeverity);

/** Same shape as ai-code-reviewer's fix-findings, so its fix.yml can take either list, or both joined. */
export function fixFindingsMarkdown(findings: Finding[]): string {
  const parts: string[] = [];
  let used = 0;
  for (const [i, f] of findings.entries()) {
    const block = [
      `### ${i + 1}. [${f.severity}] ${f.title.replace(/\s+/g, " ")}`,
      `- File: unknown. Found by playing the game (${f.scene}${f.player === "-" ? "" : `, ${f.player}, ${f.viewport}`}); find the code responsible.`,
      `- Category: playtest; reviewer confidence: ${f.confidence}%`,
      "",
      f.actual.trim(),
      "",
      `Expected: ${f.expected.trim()}`,
      ...(f.steps.length ? ["", "Steps to reproduce:", ...f.steps.map((s, k) => `${k + 1}. ${s.replace(/\s+/g, " ")}`)] : []),
    ].join("\n");
    if (used + block.length > MAX_FIX_CHARS) break;
    used += block.length;
    parts.push(block);
  }
  if (parts.length < findings.length) parts.push(`(${findings.length - parts.length} more finding(s) omitted for length.)`);
  return parts.join("\n\n");
}
