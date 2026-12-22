export interface PullRequestInfo {
  number: number;
  title: string;
  body: string;
  draft: boolean;
  headSha: string;
  baseSha: string;
  baseRef: string;
  headRef: string;
  author: string;
  htmlUrl: string;
}

export interface IssueComment {
  id: number;
  body: string;
}

/**
 * Everything the playtester needs from a code host. Deliberately has NO method
 * that approves, requests changes, merges or closes: the playtester can
 * only read and comment.
 */
export interface Platform {
  readonly name: "github" | "gitea";
  readonly repo: { owner: string; name: string };
  /** Base URL for links to files in the web UI, e.g. https://github.com/o/r */
  readonly webBaseUrl: string;

  getPullRequest(n: number): Promise<PullRequestInfo>;
  /** Paths of the files the PR changes. */
  listChangedFiles(n: number): Promise<string[]>;
  /** Raw file contents at a commit, or null if the file does not exist there. */
  getFileContent(path: string, ref: string): Promise<string | null>;
  listIssueComments(n: number): Promise<IssueComment[]>;
  createIssueComment(n: number, body: string): Promise<void>;
  updateIssueComment(id: number, body: string): Promise<void>;
}
