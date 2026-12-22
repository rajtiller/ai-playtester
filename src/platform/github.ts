import { encodePath, HttpClient } from "./http.js";
import type { IssueComment, Platform, PullRequestInfo } from "./types.js";

const MAX_PAGES = 30; // GitHub's files endpoint stops at 3000 files.

interface GhFile {
  filename: string;
}

export class GitHubPlatform implements Platform {
  readonly name = "github" as const;
  private readonly http: HttpClient;
  private readonly base: string;

  constructor(
    apiUrl: string,
    token: string,
    readonly repo: { owner: string; name: string },
    readonly webBaseUrl: string,
  ) {
    this.http = new HttpClient({ baseUrl: apiUrl, authHeader: `Bearer ${token}` });
    this.base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  }

  async getPullRequest(n: number): Promise<PullRequestInfo> {
    const pr = await this.http.json<any>(`${this.base}/pulls/${n}`, { accept: "application/vnd.github+json" });
    return {
      number: pr.number,
      title: pr.title ?? "",
      body: pr.body ?? "",
      draft: Boolean(pr.draft),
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
      const batch = await this.http.json<GhFile[]>(`${this.base}/pulls/${n}/files?per_page=100&page=${page}`, {
        accept: "application/vnd.github+json",
      });
      out.push(...batch.map((f) => f.filename));
      if (batch.length < 100) break;
    }
    return out;
  }

  async getFileContent(path: string, ref: string): Promise<string | null> {
    return this.http.text(`${this.base}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`, {
      accept: "application/vnd.github.raw",
      allow404: true,
    });
  }

  async listIssueComments(n: number): Promise<IssueComment[]> {
    const out: IssueComment[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await this.http.json<any[]>(`${this.base}/issues/${n}/comments?per_page=100&page=${page}`);
      out.push(...batch.map((c) => ({ id: c.id, body: c.body ?? "" })));
      if (batch.length < 100) break;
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
