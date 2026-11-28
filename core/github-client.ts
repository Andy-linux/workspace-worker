import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { GwwConfig } from "./config.js";
import type { AuditLogger, Redactor } from "./redactor.js";
import type { StateDb } from "./state-db.js";

const execFileAsync = promisify(execFile);

export type GitHubIssue = {
  id: number;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  user_login: string;
  labels: string[];
  created_at: string;
  updated_at: string;
  html_url: string;
  is_pull_request: boolean;
};

export type GitHubComment = {
  id: number;
  body: string;
  user_login: string;
  created_at: string;
  updated_at: string;
  html_url: string;
};

export type GitHubPollResult<T> = {
  notModified: boolean;
  items: T[];
  pollIntervalMs: number | null;
};

export type GitHubRateInfo = {
  remaining: number | null;
  limit: number | null;
  resetAt: number | null;
  backoffUntil: number | null;
  serverPollIntervalMs: number | null;
};

export interface GitHubTransport {
  verifyRepository(): Promise<{ id: number; full_name: string; private: boolean }>;
  listOpenIssues(): Promise<GitHubPollResult<GitHubIssue>>;
  listIssueComments(issueNumber: number, sinceIso?: string | null): Promise<GitHubPollResult<GitHubComment>>;
  createComment(issueNumber: number, body: string): Promise<{ id: number; html_url: string }>;
  createIssue(params: { title: string; body: string; labels?: string[] }): Promise<{ number: number; html_url: string }>;
  updateIssue(issueNumber: number, patch: { state?: "open" | "closed"; labels?: string[] }): Promise<void>;
  addLabels(issueNumber: number, labels: string[]): Promise<void>;
  getRateInfo(): GitHubRateInfo;
}

export class GitHubRateLimitError extends Error {
  readonly retryAfterMs: number;
  readonly status: number;

  constructor(message: string, status: number, retryAfterMs: number) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/i);
    if (match?.[1]) return match[1];
  }
  return null;
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((r) => setTimeout(r, ms));
}

export class RestGitHubClient implements GitHubTransport {
  private readonly config: GwwConfig;
  private readonly db: StateDb;
  private readonly redactor: Redactor;
  private readonly logger: AuditLogger;

  private cachedToken: string | null = null;
  private serialChain: Promise<void> = Promise.resolve();
  private lastWriteAt = 0;

  private rateInfo: GitHubRateInfo = {
    remaining: null,
    limit: null,
    resetAt: null,
    backoffUntil: null,
    serverPollIntervalMs: null,
  };

  constructor(opts: {
    config: GwwConfig;
    db: StateDb;
    redactor: Redactor;
    logger: AuditLogger;
  }) {
    this.config = opts.config;
    this.db = opts.db;
    this.redactor = opts.redactor;
    this.logger = opts.logger;
  }

  getRateInfo(): GitHubRateInfo {
    return { ...this.rateInfo };
  }

  private async resolveToken(): Promise<string> {
    if (this.cachedToken) return this.cachedToken;

    if (process.env.GWW_GITHUB_TOKEN?.trim()) {
      this.cachedToken = process.env.GWW_GITHUB_TOKEN.trim();
      this.redactor.registerSecret(this.cachedToken);
      return this.cachedToken;
    }

    const dpapiPath = path.join(this.config.logging.state_dir, ".gh-pat.dpapi");
    if (fs.existsSync(dpapiPath)) {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String((Get-Content -Raw -Path '${dpapiPath.replace(/'/g, "''")}').Trim()); [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))`,
        ],
        { windowsHide: true, timeout: 10_000 },
      );
      const token = stdout.trim();
      if (token) {
        this.cachedToken = token;
        this.redactor.registerSecret(token);
        return token;
      }
    }

    const { stdout } = await execFileAsync("gh", ["auth", "token"], {
      windowsHide: true,
      timeout: 10_000,
    });
    const token = stdout.trim();
    if (!token) {
      throw new Error("No GitHub token available (set DPAPI PAT via scripts/set-pat.ps1 or sign in with `gh auth login`)");
    }
    this.cachedToken = token;
    this.redactor.registerSecret(token);
    return token;
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serialChain.then(fn, fn);
    this.serialChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private updateRateHeaders(headers: Headers): void {
    const rem = headers.get("x-ratelimit-remaining");
    const lim = headers.get("x-ratelimit-limit");
    const reset = headers.get("x-ratelimit-reset");
    const pollSec = headers.get("x-poll-interval");
    if (rem !== null && !Number.isNaN(Number(rem))) this.rateInfo.remaining = Number(rem);
    if (lim !== null && !Number.isNaN(Number(lim))) this.rateInfo.limit = Number(lim);
    if (reset !== null && !Number.isNaN(Number(reset))) this.rateInfo.resetAt = Number(reset) * 1000;
    if (pollSec !== null && !Number.isNaN(Number(pollSec)) && Number(pollSec) > 0) {
      this.rateInfo.serverPollIntervalMs = Number(pollSec) * 1000;
    }
  }

  private async request(
    method: "GET" | "POST" | "PATCH",
    url: string,
    opts?: { body?: unknown; useEtag?: boolean; writeAction?: string },
  ): Promise<{ status: number; data: unknown; headers: Headers }> {
    return this.runSerialized(async () => {
      const now = Date.now();
      if (this.rateInfo.backoffUntil && now < this.rateInfo.backoffUntil) {
        throw new GitHubRateLimitError(
          `GitHub client in backoff for ${Math.ceil((this.rateInfo.backoffUntil - now) / 1000)}s`,
          429,
          this.rateInfo.backoffUntil - now,
        );
      }

      if (method !== "GET") {
        // P0-01: enforce minimum write spacing (>= 1.2s) and check soft hourly budget
        const waitGap = this.config.github.min_write_gap_ms - (Date.now() - this.lastWriteAt);
        if (waitGap > 0) await sleep(waitGap);

        const counts = this.db.getWriteCounts();
        if (counts.last1h >= this.config.github.write_budget_soft_cap_per_hour) {
          const delayMs = 60_000;
          this.rateInfo.backoffUntil = Date.now() + delayMs;
          throw new GitHubRateLimitError(
            `Soft hourly write cap reached (${counts.last1h}/${this.config.github.write_budget_soft_cap_per_hour}); backing off 60s`,
            429,
            delayMs,
          );
        }
        if (counts.last1h >= this.config.github.write_budget_warn_per_hour) {
          this.logger.log("warn", `GitHub write budget warning: ${counts.last1h}/${this.config.github.write_budget_soft_cap_per_hour} writes in past hour`);
        }
      }

      const token = await this.resolveToken();
      const headers: Record<string, string> = {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": `gww-worker/1.2 (${this.config.worker.name})`,
      };
      if (opts?.body !== undefined) {
        headers["content-type"] = "application/json";
      }
      if (opts?.useEtag && method === "GET") {
        const cached = this.db.getEtag(url);
        if (cached.etag) headers["if-none-match"] = cached.etag;
      }

      const resp = await fetch(url, {
        method,
        headers,
        body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });

      this.updateRateHeaders(resp.headers);

      if (method !== "GET") {
        this.lastWriteAt = Date.now();
        if (resp.ok) {
          this.db.recordGithubWrite(opts?.writeAction ?? method);
        }
      }

      if (resp.status === 304) {
        return { status: 304, data: null, headers: resp.headers };
      }

      if (resp.status === 403 || resp.status === 429) {
        const text = await resp.text();
        const retryAfterSec = Number(resp.headers.get("retry-after"));
        let waitMs = !Number.isNaN(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 60_000;
        if (this.rateInfo.remaining === 0 && this.rateInfo.resetAt && this.rateInfo.resetAt > Date.now()) {
          waitMs = Math.max(waitMs, this.rateInfo.resetAt - Date.now() + 2000);
        }
        if (resp.status === 429 || /rate limit|secondary rate/i.test(text)) {
          this.rateInfo.backoffUntil = Date.now() + waitMs;
          this.logger.log("warn", `GitHub rate limit (${resp.status}); backing off ${Math.ceil(waitMs / 1000)}s`);
          throw new GitHubRateLimitError(
            `GitHub HTTP ${resp.status}: ${this.redactor.redactText(text.slice(0, 300))}`,
            resp.status,
            waitMs,
          );
        }
        throw new Error(`GitHub HTTP ${resp.status}: ${this.redactor.redactText(text.slice(0, 300))}`);
      }

      const text = await resp.text();
      if (!resp.ok) {
        throw new Error(`GitHub HTTP ${resp.status} (${method} ${url}): ${this.redactor.redactText(text.slice(0, 400))}`);
      }

      if (opts?.useEtag && method === "GET") {
        const etag = resp.headers.get("etag");
        const lm = resp.headers.get("last-modified");
        if (etag || lm) this.db.setEtag(url, etag, lm);
      }

      const data = text ? JSON.parse(text) : null;
      return { status: resp.status, data, headers: resp.headers };
    });
  }

  async verifyRepository(): Promise<{ id: number; full_name: string; private: boolean }> {
    const url = `https://api.github.com/repos/${this.config.github.repository}`;
    const res = await this.request("GET", url);
    const raw = res.data as { id: number; full_name: string; private: boolean };
    if (this.config.github.repository_id > 0 && raw.id !== this.config.github.repository_id) {
      throw new Error(
        `Repository ID mismatch: expected ${this.config.github.repository_id}, got ${raw.id} (${raw.full_name})`,
      );
    }
    if (!raw.private) {
      throw new Error(`Refusing to operate on non-private repository ${raw.full_name}`);
    }
    return raw;
  }

  async listOpenIssues(): Promise<GitHubPollResult<GitHubIssue>> {
    const firstUrl = `https://api.github.com/repos/${this.config.github.repository}/issues?state=open&sort=updated&direction=desc&per_page=50`;
    const first = await this.request("GET", firstUrl, { useEtag: true });
    if (first.status === 304) {
      return { notModified: true, items: [], pollIntervalMs: this.rateInfo.serverPollIntervalMs };
    }
    const items: GitHubIssue[] = [];
    const appendPage = (rawList: unknown) => {
      if (!Array.isArray(rawList)) return;
      for (const r of rawList as Array<Record<string, unknown>>) {
        const user = r.user as { login?: string } | undefined;
        const labels = Array.isArray(r.labels)
          ? (r.labels as Array<{ name?: string } | string>).map((l) => (typeof l === "string" ? l : (l.name ?? "")))
          : [];
        items.push({
          id: Number(r.id),
          number: Number(r.number),
          title: String(r.title ?? ""),
          body: String(r.body ?? ""),
          state: r.state === "closed" ? "closed" : "open",
          user_login: String(user?.login ?? ""),
          labels,
          created_at: String(r.created_at ?? ""),
          updated_at: String(r.updated_at ?? ""),
          html_url: String(r.html_url ?? ""),
          is_pull_request: Boolean(r.pull_request),
        });
      }
    };

    appendPage(first.data);
    let nextUrl = parseNextLink(first.headers.get("link"));
    while (nextUrl) {
      const page = await this.request("GET", nextUrl, { useEtag: false });
      appendPage(page.data);
      nextUrl = parseNextLink(page.headers.get("link"));
    }

    return {
      notModified: false,
      items: items.filter((i) => !i.is_pull_request),
      pollIntervalMs: this.rateInfo.serverPollIntervalMs,
    };
  }

  async listIssueComments(issueNumber: number, sinceIso?: string | null): Promise<GitHubPollResult<GitHubComment>> {
    const qs = new URLSearchParams({ per_page: "100" });
    if (sinceIso) qs.set("since", sinceIso);
    const firstUrl = `https://api.github.com/repos/${this.config.github.repository}/issues/${issueNumber}/comments?${qs.toString()}`;
    const first = await this.request("GET", firstUrl, { useEtag: true });
    if (first.status === 304) {
      return { notModified: true, items: [], pollIntervalMs: this.rateInfo.serverPollIntervalMs };
    }

    const items: GitHubComment[] = [];
    const appendPage = (rawList: unknown) => {
      if (!Array.isArray(rawList)) return;
      for (const r of rawList as Array<Record<string, unknown>>) {
        const user = r.user as { login?: string } | undefined;
        items.push({
          id: Number(r.id),
          body: String(r.body ?? ""),
          user_login: String(user?.login ?? ""),
          created_at: String(r.created_at ?? ""),
          updated_at: String(r.updated_at ?? ""),
          html_url: String(r.html_url ?? ""),
        });
      }
    };

    appendPage(first.data);
    let nextUrl = parseNextLink(first.headers.get("link"));
    while (nextUrl) {
      const page = await this.request("GET", nextUrl, { useEtag: false });
      appendPage(page.data);
      nextUrl = parseNextLink(page.headers.get("link"));
    }

    return {
      notModified: false,
      items,
      pollIntervalMs: this.rateInfo.serverPollIntervalMs,
    };
  }

  async createComment(issueNumber: number, body: string): Promise<{ id: number; html_url: string }> {
    const url = `https://api.github.com/repos/${this.config.github.repository}/issues/${issueNumber}/comments`;
    const res = await this.request("POST", url, { body: { body }, writeAction: "create_comment" });
    const raw = res.data as { id: number; html_url: string };
    return { id: raw.id, html_url: raw.html_url };
  }

  async createIssue(params: {
    title: string;
    body: string;
    labels?: string[];
  }): Promise<{ number: number; html_url: string }> {
    const url = `https://api.github.com/repos/${this.config.github.repository}/issues`;
    const res = await this.request("POST", url, { body: params, writeAction: "create_issue" });
    const raw = res.data as { number: number; html_url: string };
    return { number: raw.number, html_url: raw.html_url };
  }

  async updateIssue(issueNumber: number, patch: { state?: "open" | "closed"; labels?: string[] }): Promise<void> {
    const url = `https://api.github.com/repos/${this.config.github.repository}/issues/${issueNumber}`;
    await this.request("PATCH", url, { body: patch, writeAction: "update_issue" });
  }

  async addLabels(issueNumber: number, labels: string[]): Promise<void> {
    const url = `https://api.github.com/repos/${this.config.github.repository}/issues/${issueNumber}/labels`;
    await this.request("POST", url, { body: { labels }, writeAction: "add_labels" });
  }
}
