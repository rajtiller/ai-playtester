import { encodePath, HttpClient } from "./http.js";
import type { IssueComment, Platform, PullRequestInfo } from "./types.js";

// Gitea's default MAX_RESPONSE_ITEMS is 50.
const PAGE = 50;
const MAX_PAGES = 40;

/** Gitea and Forgejo (API v1). */
export class GiteaPlatform implements Platform {
  readonly name = "gitea" as const;
  private readonly http: HttpClient;
  private readonly base: string;

  constructor(
    apiUrl: string,
    token: string,
    readonly repo: { owner: string; name: string },
    readonly webBaseUrl: string,
  ) {
    this.http = new HttpClient({ baseUrl: apiUrl, authHeader: `token ${token}` });
    this.base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  }

  async getPullRequest(n: number): Promise<PullRequestInfo> {
    const pr = await this.http.json<any>(`${this.base}/pulls/${n}`);
    const title: string = pr.title ?? "";
    return {
      number: pr.number,
      title,
      body: pr.body ?? "",
      // Older Gitea marks drafts only with a WIP title prefix.
      draft: Boolean(pr.draft) || /^\s*(\[wip\]|wip:)/i.test(title),
      headSha: pr.head.sha,
      baseSha: pr.base.sha,
      baseRef: pr.base.ref,
      headRef: pr.head.ref,
      author: pr.user?.login ?? "",
      htmlUrl: pr.html_url ?? "",
    };
  }

  async listChangedFiles(n: number): Promise<string[]> {
    const out: string[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await this.http.json<any[]>(`${this.base}/pulls/${n}/files?limit=${PAGE}&page=${page}`);
      out.push(...batch.map((f) => f.filename));
      if (batch.length < PAGE) break;
    }
    return out;
  }

  async getFileContent(path: string, ref: string): Promise<string | null> {
    return this.http.text(`${this.base}/raw/${encodePath(path)}?ref=${encodeURIComponent(ref)}`, {
      allow404: true,
    });
  }

  async listIssueComments(n: number): Promise<IssueComment[]> {
    const out: IssueComment[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await this.http.json<any[]>(`${this.base}/issues/${n}/comments?limit=${PAGE}&page=${page}`);
      out.push(...batch.map((c) => ({ id: c.id, body: c.body ?? "" })));
      if (batch.length < PAGE) break;
    }
    return out;
  }

  async createIssueComment(n: number, body: string): Promise<void> {
    await this.http.json(`${this.base}/issues/${n}/comments`, { method: "POST", body: { body } });
  }

  async updateIssueComment(id: number, body: string): Promise<void> {
    await this.http.json(`${this.base}/issues/comments/${id}`, { method: "PATCH", body: { body } });
  }
}
