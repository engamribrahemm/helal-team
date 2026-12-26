// Reads and writes the data files in the private GitHub repo. The key never leaves the server.
const FILES = {
  team: "team.json",
  projects: "projects.json",
  drive: "drive.json",
  tasks: "daily-tasks.json",
  reports: "reports.json",
  attendance: "attendance.json",
  hr: "hr.json",
};
export const FILE_NAMES = Object.keys(FILES);
const FOLDER = "helal";
const FRESH_MS = 8000;

export class GitHubError extends Error {
  constructor(message, status = 503) {
    super(message);
    this.status = status;
  }
}

export class GitHubStore {
  constructor(env) {
    this.env = env;
    this.files = new Map();
    this.etag = "";
    this.checkedAt = 0;
    this.keyExpiresAt = "";
    this.refreshing = null;
  }

  async request(path, { accept = "application/vnd.github+json", ...init } = {}) {
    if (!this.env.GITHUB_TOKEN) throw new GitHubError("The server has no GitHub key yet. Add GITHUB_TOKEN in Cloudflare.");
    let res;
    try {
      res = await fetch(`${this.env.GITHUB_API || "https://api.github.com"}/repos/${this.env.GITHUB_REPO}/${path}`, {
        ...init,
        headers: {
          Accept: accept,
          Authorization: `Bearer ${this.env.GITHUB_TOKEN}`,
          "User-Agent": "helal-board",
          "X-GitHub-Api-Version": "2022-11-28",
          ...init.headers,
        },
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new GitHubError("The server could not reach GitHub. Try again in a minute.");
    }
    const expires = res.headers.get("github-authentication-token-expiration");
    if (expires) this.keyExpiresAt = expires;
    if (res.status === 401) throw new GitHubError("The server's GitHub key expired or was deleted. An admin must add a new one in Cloudflare.");
    if (res.status === 404 && init.method !== "PUT") throw new GitHubError("The server's GitHub key cannot open the Helal repo.");
    if (res.status === 403 || res.status === 429) {
      throw new GitHubError(res.headers.get("x-ratelimit-remaining") === "0" || res.status === 429
        ? "GitHub is busy. Try again in a few minutes."
        : "The server's GitHub key cannot save to the Helal repo. It needs Contents: Read and write.");
    }
    return res;
  }

  /** All files, checked against GitHub at most every few seconds. */
  async load({ fresh = false } = {}) {
    if (!fresh && this.files.size && Date.now() - this.checkedAt < FRESH_MS) return this.files;
    this.refreshing ||= this.refresh().finally(() => { this.refreshing = null; });
    try {
      await this.refreshing;
    } catch (err) {
      // Reading can continue from memory while GitHub is down. Saving asks for `fresh` and stops here.
      if (fresh || !this.files.size) throw err;
    }
    return this.files;
  }

  async refresh() {
    const res = await this.request(`contents/${FOLDER}?ref=${encodeURIComponent(this.env.GITHUB_BRANCH)}`, {
      headers: this.etag ? { "If-None-Match": this.etag } : {},
    });
    if (res.status !== 304) {
      if (!res.ok) throw new GitHubError(`GitHub answered ${res.status}. Try again in a minute.`);
      const listed = new Map((await res.json()).map((entry) => [entry.name, entry.sha]));
      await Promise.all(FILE_NAMES.map(async (name) => {
        const sha = listed.get(FILES[name]);
        if (!sha) throw new GitHubError(`helal/${FILES[name]} is missing from the repo.`);
        if (this.files.get(name)?.sha !== sha) this.files.set(name, { sha, data: await this.blob(sha, name) });
      }));
      this.etag = res.headers.get("etag") || "";
    }
    this.checkedAt = Date.now();
  }

  async blob(sha, name) {
    const res = await this.request(`git/blobs/${sha}`, { accept: "application/vnd.github.raw+json" });
    if (!res.ok) throw new GitHubError(`GitHub answered ${res.status}. Try again in a minute.`);
    try {
      return JSON.parse(await res.text());
    } catch {
      throw new GitHubError(`helal/${FILES[name]} is not valid JSON. Undo the last edit to it on GitHub.`);
    }
  }

  /** Saves one file. Returns false when someone else changed it first. */
  async save(name, data, message) {
    const res = await this.request(`contents/${FOLDER}/${FILES[name]}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message,
        content: toBase64(`${JSON.stringify(data, null, 2)}\n`),
        branch: this.env.GITHUB_BRANCH,
        sha: this.files.get(name).sha,
      }),
    });
    if (res.status === 409 || res.status === 422) return false;
    if (!res.ok) throw new GitHubError(`GitHub did not save the change (${res.status}). Try again.`);
    const { content } = await res.json();
    this.files.set(name, { sha: content.sha, data });
    this.etag = "";
    this.checkedAt = Date.now();
    return true;
  }

  keyDaysLeft() {
    const at = Date.parse(this.keyExpiresAt.replace(" UTC", "Z").replace(" ", "T"));
    return Number.isFinite(at) ? Math.floor((at - Date.now()) / 86400000) : null;
  }
}

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
