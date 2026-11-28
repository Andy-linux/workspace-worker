import fs from "node:fs";
import path from "node:path";

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

export class Redactor {
  private readonly dynamicSecrets = new Set<string>();

  registerSecret(secret: string | null | undefined): void {
    if (secret && secret.trim().length >= 8) {
      if (!this.dynamicSecrets.has(secret.trim())) {
        this.dynamicSecrets.add(secret.trim());
        this.sourceSecretRevision++;
      }
    }
  }


  private sourceSecretRevision = 0;
  get sourceRevision(): number { return this.sourceSecretRevision; }

  /** Source view: retain all non-secret bytes, including CRLF/BOM/ANSI.
   * Explicitly mask known credentials without shifting UTF-8 byte positions.
   */
  redactSecretsLossless(input: string): string {
    const mask = (s: string) => s.replace(/[^\r\n]+/gu, part => "*".repeat(Buffer.byteLength(part, "utf8")));
    let text = input;
    for (const secret of this.dynamicSecrets) {
      text = text.split(secret).join(mask(secret));
    }
    return text
      .replace(/(\/mcp\/)([A-Za-z0-9_-]{24,})/g, (_m, prefix: string, value: string) => prefix + mask(value))
      .replace(/\b(?:xapp-[0-9]-[A-Za-z0-9-]{12,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g, mask)
      .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, mask)
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, mask);
  }

  redactText(input: string): string {
    let text = String(input).replace(ANSI_RE, "").replace(/\r\n/g, "\n");
    for (const secret of this.dynamicSecrets) {
      if (text.includes(secret)) {
        text = text.split(secret).join("[REDACTED_SECRET]");
      }
    }
    return text
      .replace(/(\/mcp\/)[A-Za-z0-9_-]{24,}/g, "$1[REDACTED_MCP_SECRET]")
      .replace(/\b(xapp-[0-9]-[A-Za-z0-9-]+|xox[baprs]-[A-Za-z0-9-]+)\b/g, "[REDACTED_SLACK_TOKEN]")
      .replace(/\b(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_GH_TOKEN]")
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]")
      .replace(
        /((?:password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client_secret|authorization)\s*[:=]\s*)(?!\[REDACTED)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&]+)/gi,
        "$1[REDACTED]",
      )
      .replace(/([?&](?:token|code|key|session|access_token)=)[^&\s]+/gi, "$1[REDACTED]")
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[PRIVATE KEY REDACTED]");
  }

  redactValue<T>(value: T): T {
    if (typeof value === "string") {
      return this.redactText(value) as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactValue(item)) as T;
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        Object.defineProperty(out,k,{value:this.redactValue(v),enumerable:true,writable:true,configurable:true});
      }
      return out as T;
    }
    return value;
  }
}

export class AuditLogger {
  private readonly logsDir: string;
  private readonly redactor: Redactor;
  private readonly onLog?: (level: "info" | "warn" | "error", ts: number, message: string) => void;

  constructor(
    logsDir: string,
    redactor: Redactor,
    onLog?: (level: "info" | "warn" | "error", ts: number, message: string) => void,
  ) {
    this.logsDir = logsDir;
    this.redactor = redactor;
    this.onLog = onLog;
    fs.mkdirSync(logsDir, { recursive: true });
  }

  private rotationDay = "";
  private rotate() {
    const now=new Date().toISOString().slice(0,10);
    if(this.rotationDay===now)return;this.rotationDay=now;
    const cutoff=Date.now()-14*86400000;
    for(const name of fs.readdirSync(this.logsDir)) if(/^(?:audit-\d{4}-\d{2}-\d{2}\.jsonl|worker-\d{4}-\d{2}-\d{2}(?:-\d+)?\.log)$/.test(name)) {
      const f=path.join(this.logsDir,name);
      try{if(fs.statSync(f).mtimeMs<cutoff)fs.unlinkSync(f);}catch{}
    }
  }

  private dayStamp(): string {
    return new Date().toISOString().slice(0, 10);
  }

  audit(event: string, data: Record<string, unknown>): void {
    this.rotate();
    const safe = this.redactor.redactValue({
      ts: new Date().toISOString(),
      event,
      ...data,
    });
    const file = path.join(this.logsDir, `audit-${this.dayStamp()}.jsonl`);
    fs.appendFileSync(file, `${JSON.stringify(safe)}\n`, "utf8");
  }

  log(level: "info" | "warn" | "error", message: string, detail?: Record<string, unknown>): void {
    const ts = Date.now();
    const safeMsg = this.redactor.redactText(message);
    const safeDetail = detail ? ` ${JSON.stringify(this.redactor.redactValue(detail))}` : "";
    const line = `[${new Date(ts).toISOString()}] [${level.toUpperCase()}] ${safeMsg}${safeDetail}\n`;
    this.rotate();
    const worker=path.join(this.logsDir,"worker.log");
    if((fs.statSync(worker,{throwIfNoEntry:false})?.size??0)>50*1024*1024)
      fs.renameSync(worker,path.join(this.logsDir,`worker-${this.dayStamp()}-${ts}.log`));
    fs.appendFileSync(worker,line,"utf8");
    this.onLog?.(level, ts, safeMsg);
  }
}
