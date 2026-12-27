import { SEVERITY_LABEL, STATUS_LABEL } from "./format.js";
import type { Finding } from "./findings.js";
import type { RunResult } from "./run.js";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const img = (data: string, alt: string) => `<img loading="lazy" alt="${esc(alt)}" src="data:image/jpeg;base64,${data}">`;

function card(f: Finding, extra = ""): string {
  return `<article id="f${f.id}" class="${f.severity}"><div><p class="tag">#${f.id} · ${SEVERITY_LABEL[f.severity]} · ${f.confidence}% · ${esc(f.scene)}${f.player === "-" ? "" : ` · ${esc(f.player)} (${esc(f.viewport)})`}</p>
<h3>${esc(f.title)}</h3>${extra}
<p><b>What happened</b></p><pre>${esc(f.actual)}</pre><p><b>Expected:</b> ${esc(f.expected)}</p>
${f.steps.length ? `<p><b>Steps to reproduce</b></p><ol>${f.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : ""}
${f.trail.length ? `<details><summary>What the playtester did just before</summary><ol>${f.trail.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></details>` : ""}</div>
${f.screenshot ? img(f.screenshot, `Screenshot for ${f.title}`) : ""}</article>`;
}

/** One self-contained page: no scripts, no outside requests, everything from the game escaped. */
export function reportHtml(r: RunResult, title: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${esc(title)}</title><style>
:root{color-scheme:light dark}*{box-sizing:border-box}
body{font:16px/1.5 system-ui,sans-serif;max-width:1080px;margin:0 auto;padding:24px 16px}
article{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,340px);gap:20px;border:1px solid #8886;border-left:6px solid #888;border-radius:8px;padding:16px;margin:16px 0}
article:not(:has(>img)){grid-template-columns:minmax(0,1fr)}
.critical{border-left-color:#d33}.high{border-left-color:#e80}.medium{border-left-color:#cb0}.low{border-left-color:#38d}
h3{margin:4px 0 8px}.tag{margin:0;font-size:14px;opacity:.8}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;margin:0 0 12px}
img{max-width:100%;height:auto;border:1px solid #8886;border-radius:8px;align-self:start}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #8886;padding:6px 10px;text-align:left;vertical-align:top}
.shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:16px}figure{margin:0}figcaption{font-size:14px}
@media(max-width:700px){article{grid-template-columns:minmax(0,1fr)}}
</style></head><body><h1>${esc(title)}</h1>
<p>Model: ${esc(r.model)}. Usage: ${esc(r.usage)}.</p>${r.notes.map((n) => `<p>⚠️ ${esc(n)}</p>`).join("")}
<h2>Findings (${r.findings.length})</h2>${r.findings.map((f) => card(f)).join("") || "<p>No obvious mistakes found.</p>"}
${r.hidden.length ? `<h2>Less certain (${r.hidden.length})</h2>${r.hidden.map((f) => card(f)).join("")}` : ""}
<h2>What was played</h2><table><tr><th>Name</th><th>Result</th><th>Time</th><th>Notes</th></tr>
${r.scenes.map((s) => `<tr><td>${esc(s.name)}</td><td>${STATUS_LABEL[s.status]}</td><td>${s.seconds}s</td><td>${esc(s.note)}</td></tr>`).join("")}</table>
${r.dismissed.length ? `<details><summary><h2 style="display:inline">Dismissed on a second look (${r.dismissed.length})</h2></summary>${r.dismissed.map((d) => card(d.finding, `<p><b>Dismissed:</b> ${esc(d.reason)}</p>`)).join("")}</details>` : ""}
${r.shots.length ? `<h2>Screens</h2><div class="shots">${r.shots.map((s) => `<figure>${img(s.data, s.name)}<figcaption>${esc(s.name)}</figcaption></figure>`).join("")}</div>` : ""}
</body></html>
`;
}
