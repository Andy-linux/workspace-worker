import { MAX_WIRE_BYTES } from "./read-wire.js";
import { FileTextCache } from "./file-text-cache.js";
import { TextSource, sliceText, rawPageContent } from "./text-slicer.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { GwwBlobSummary } from "../shared/protocol.js";
import { sha256Hex, splitLinesExact } from "../shared/protocol.js";
import type { AuditLogger, Redactor } from "./redactor.js";
import type { BlobRow, StateDb } from "./state-db.js";

const MIME_TO_EXT: Record<string, string> = {
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "application/octet-stream": ".bin",
};

function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }
  return null;
}

export class BlobStore {
  private readonly dir: string;
  private readonly textCache = new FileTextCache();
  private readonly maxTotalBytes: number;
  private readonly ttlDays: number;
  private readonly inlineMaxChars: number;
  private readonly maxWireBytes: number;
  private readonly db: StateDb;
  private readonly redactor: Redactor;
  private readonly logger: AuditLogger;

  constructor(opts: {
    dir: string;
    maxTotalBytes: number;
    ttlDays: number;
    inlineMaxChars: number;
    maxWireBytes?: number;
    db: StateDb;
    redactor: Redactor;
    logger: AuditLogger;
  }) {
    this.dir = opts.dir;
    this.maxTotalBytes = opts.maxTotalBytes;
    this.ttlDays = opts.ttlDays;
    this.inlineMaxChars = opts.inlineMaxChars;
    this.maxWireBytes=opts.maxWireBytes??MAX_WIRE_BYTES;
    this.db = opts.db;
    this.redactor = opts.redactor;
    this.logger = opts.logger;
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private nextBlobId(): string {
    return `blob_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  }

  saveText(params: {
    requestId: string;
    stepId: string;
    text: string;
    mimeType?: "text/plain" | "application/json" | "text/markdown";
  }): { blob: GwwBlobSummary; preview: string; truncated: boolean } {
    const mime = params.mimeType ?? "text/plain";
    const safeText = this.redactor.redactText(params.text);
    const buf = Buffer.from(safeText, "utf8");
    const blobId = this.nextBlobId();
    const ext = ".txt";
    const filePath = path.join(this.dir, `${blobId}${ext}`);
    fs.writeFileSync(filePath, buf);

    const now = Date.now();
    const expiresAt = now + this.ttlDays * 24 * 3600 * 1000;
    const summary: GwwBlobSummary = {
      blob_id: blobId,
      step_id: params.stepId,
      mime_type: mime,
      encoding: "utf-8",
      size_bytes: buf.length,
      total_lines: new TextSource(buf).totalLines,
      sha256: sha256Hex(buf),
      file_path: filePath,
    };
    fs.writeFileSync(path.join(this.dir, blobId + ".meta.json"), JSON.stringify({ ...summary, request_id: params.requestId, created_at: now, expires_at: expiresAt }), "utf8");
    this.db.insertBlob({
      ...summary,
      request_id: params.requestId,
      created_at: now,
      expires_at: expiresAt,
    });
    this.prune();

    const truncated = safeText.length > this.inlineMaxChars;
    const preview = truncated ? this.buildSmartPreview(safeText, blobId) : safeText;
    return { blob: summary, preview, truncated };
  }

  saveBinary(params: {
    requestId: string;
    stepId: string;
    data: Buffer;
    mimeType: string;
  }): GwwBlobSummary {
    const blobId = this.nextBlobId();
    const ext = MIME_TO_EXT[params.mimeType] ?? ".bin";
    const filePath = path.join(this.dir, `${blobId}${ext}`);
    fs.writeFileSync(filePath, params.data);

    const dims = params.mimeType === "image/png" ? parsePngDimensions(params.data) : null;
    const now = Date.now();
    const expiresAt = now + this.ttlDays * 24 * 3600 * 1000;
    const summary: GwwBlobSummary = {
      blob_id: blobId,
      step_id: params.stepId,
      mime_type: params.mimeType,
      encoding: "binary",
      size_bytes: params.data.length,
      sha256: sha256Hex(params.data),
      file_path: filePath,
      width: dims?.width,
      height: dims?.height,
    };
    this.db.insertBlob({
      ...summary,
      request_id: params.requestId,
      created_at: now,
      expires_at: expiresAt,
    });
    this.prune();
    return summary;
  }

  private buildSmartPreview(text: string, blobId: string): string {
    const lines = splitLinesExact(text);
    const headBudget = Math.floor(this.inlineMaxChars * 0.55);
    const tailBudget = Math.floor(this.inlineMaxChars * 0.3);
    const head = text.slice(0, headBudget);
    const tail = text.slice(-tailBudget);
    const errorLines = lines
      .map((l, idx) => ({ idx: idx + 1, l }))
      .filter(({ l }) => /\b(error|exception|failed|fatal|traceback)\b/i.test(l))
      .slice(0, 12)
      .map(({ idx, l }) => `L${idx}: ${l.slice(0, 200)}`);

    const parts = [
      head,
      `\n\n--- [TRUNCATED: ${lines.length} lines, ${Buffer.byteLength(text, "utf8")} bytes. Full content stored in ${blobId}. Use blob.read or blob.grep] ---\n`,
    ];
    if (errorLines.length > 0) {
      parts.push(`Key error/failure lines:\n${errorLines.join("\n")}\n---\n`);
    }
    parts.push(tail);
    return parts.join("");
  }

  getInfo(blobId: string): BlobRow | null {
    const row = this.db.getBlob(blobId, true);
    if (!row) return null;
    this.logger.audit("blob.info", { blob_id: blobId, mime_type: row.mime_type, size_bytes: row.size_bytes });
    return row;
  }

  loadTextSource(blobId: string) {
    const row = this.db.getBlob(blobId, true);
    if (!row) throw new Error("Blob not found: " + blobId);
    if (row.encoding === "binary") throw new Error("Binary blob: " + blobId);
    const cached=this.textCache.read(row.file_path,0,s=>s,true);
    if(cached.kind!=="text"||cached.file_sha256!==row.sha256)throw new Error("Blob integrity mismatch: "+blobId);
    return { row, source:cached.source };
  }

  readTextSlice(params: {blobId:string;offsetLine?:number;maxLines?:number;maxChars?:number}) {
    const {row,source}=this.loadTextSource(params.blobId);
    const page=sliceText(source,{start_line:params.offsetLine ?? 1,limit:params.maxLines,max_bytes:params.maxChars},{
      maxWireBytes:this.maxWireBytes,serialize:v=>JSON.stringify(v)
    });
    return {blob_id:row.blob_id,mime_type:row.mime_type,...page,
      offset_line:page.returned_start_line ?? params.offsetLine ?? 1,
      returned_lines:page.returned_start_line===null?0:page.returned_end_line!-page.returned_start_line+1,
      content:rawPageContent(page)};
  }

  prune(): number {
    const toRemove = this.db.listExpiredOrExcessBlobs(Date.now(), this.maxTotalBytes);
    for (const row of toRemove) {
      try {
        this.textCache.delete(row.file_path);
        if (fs.existsSync(row.file_path)) fs.unlinkSync(row.file_path);
        fs.rmSync(path.join(this.dir, row.blob_id + ".meta.json"), {force:true});
      } catch {}
      this.db.deleteBlobRow(row.blob_id);
    }
    return toRemove.length;
  }
}
