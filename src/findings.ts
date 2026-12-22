import { severityRank, type Severity } from "./config.js";

export interface Finding {
  id: number;
  source: "check" | "monitor" | "ai";
  severity: Severity;
  confidence: number;
  title: string;
  /** What happened, and why that is wrong. */
  actual: string;
  expected: string;
  steps: string[];
  /** The check or flow it was seen in. */
  scene: string;
  player: string;
  viewport: string;
  /** JPEG, base64. */
  screenshot?: string;
  /** What the playtester actually did just before, recorded by the tool rather than the model. */
  trail: string[];
}

export type NewFinding = Omit<Finding, "id">;

const key = (f: NewFinding) => `${f.source === "ai" ? f.scene : ""}|${f.title.toLowerCase().replace(/\W+/g, " ").trim()}`;

export class FindingLog {
  readonly all: Finding[] = [];
  private readonly seen = new Set<string>();

  /** Returns the stored finding, or null when the same problem was already recorded. */
  add(f: NewFinding): Finding | null {
    const k = key(f);
    if (this.seen.has(k)) return null;
    this.seen.add(k);
    const stored = { ...f, id: this.all.length + 1 };
    this.all.push(stored);
    return stored;
  }
}

export const bySeverity = (a: Finding, b: Finding) =>
  severityRank(b.severity) - severityRank(a.severity) || b.confidence - a.confidence || a.id - b.id;
