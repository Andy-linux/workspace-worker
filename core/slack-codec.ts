import { MAX_WIRE_BYTES, getReadPlan } from "./read-wire.js";
import { NON_SPILLABLE_OPS, TextSource, spillSummary, WireBudgetError } from "./text-slicer.js";
import { sha256Hex } from "../shared/protocol.js";
import type { KnownBlock } from "@slack/types";
import type {
  ExtractedRequest,
  GwwBlobSummary,
  GwwNormalizedRequest,
  GwwResponse,
  GwwStep,
  GwwStepResult,
} from "../shared/protocol.js";
import { extractGwwRequest, parseGwwRequestPayload } from "../shared/protocol.js";

export type SlackRichTextElement = {
  type?: string;
  text?: string;
  url?: string;
  name?: string;
  style?: {
    code?: boolean;
    bold?: boolean;
    italic?: boolean;
  };
  elements?: SlackRichTextElement[];
};

export type SlackBlock = {
  type?: string;
  block_id?: string;
  elements?: SlackRichTextElement[];
};

export type BlobMaterializer = (params: {
  requestId: string;
  stepId: string;
  text: string;
  mimeType: "text/plain" | "application/json";
}) => GwwBlobSummary;

export type FormattedSlackReply = {
  /** Concise plain fallback text for Slack notifications (not parsed for JSON payload). */
  text: string;
  /** Native Block Kit payload with human summary + lossless `rich_text_preformatted` JSON. */
  blocks: KnownBlock[];
  /** Exact raw JSON string placed inside `rich_text_preformatted`. */
  json: string;
  /** Final bounded response object (with all newly materialized `blob_id`s & `blobs[]`). */
  response: GwwResponse;
};

const B64_FIELD_MAP: Record<string, string> = {
  content_b64: "content",
  old_b64: "old",
  new_b64: "new",
  command_b64: "command",
  code_b64: "code",
  text_b64: "text",
};

export function decodeBase64Params(step: GwwStep): GwwStep {
  const params = { ...step.params };
  let changed = false;
  for (const [b64Key, targetKey] of Object.entries(B64_FIELD_MAP)) {
    const rawVal = params[b64Key];
    if (typeof rawVal === "string") {
      params[targetKey] = Buffer.from(rawVal, "base64").toString("utf8");
      delete params[b64Key];
      changed = true;
    }
  }
  if (Array.isArray(params.edits)) {
    params.edits = params.edits.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const e = { ...(entry as Record<string, unknown>) };
      if (typeof e.old_b64 === "string") {
        e.old = Buffer.from(e.old_b64, "base64").toString("utf8");
        delete e.old_b64;
        changed = true;
      }
      if (typeof e.new_b64 === "string") {
        e.new = Buffer.from(e.new_b64, "base64").toString("utf8");
        delete e.new_b64;
        changed = true;
      }
      return e;
    });
  }
  return changed ? { ...step, params } : step;
}

export function applyChannelWorkspacePolicy(
  req: GwwNormalizedRequest,
  boundWorkspace: string | undefined,
): { ok: true; request: GwwNormalizedRequest } | { ok: false; error: string } {
  const decodedSteps = req.steps.map(decodeBase64Params);

  if (!boundWorkspace || boundWorkspace === "*") {
    return { ok: true, request: { ...req, steps: decodedSteps } };
  }

  const normalizedBound = boundWorkspace.trim();
  const mappedSteps: GwwStep[] = [];
  for (const step of decodedSteps) {
    // Global/comm/blob/adb ops don't require workspace unless specified
    const isGlobalOp =
      step.op.startsWith("comm.") ||
      step.op.startsWith("blob.") ||
      step.op === "workspace.list" ||
      step.op === "workspace.request_register" ||
      step.op === "channel.request_bind" ||
      step.op === "workspace.overview" ||
      step.op === "worker.restart" ||
      step.op === "adb.probe" ||
      step.op === "adb.command";

    if (step.workspace && step.workspace !== normalizedBound) {
      return {
        ok: false,
        error: `Channel is bound exclusively to workspace '${normalizedBound}'; step '${step.id}' requested '${step.workspace}' (cross-channel access denied).`,
      };
    }

    mappedSteps.push({
      ...step,
      workspace: step.workspace ?? (isGlobalOp ? undefined : normalizedBound),
    });
  }

  return { ok: true, request: { ...req, steps: mappedSteps } };
}

/**
 * Extracts raw lossless JSON code blocks directly from Slack's structured Block Kit
 * (`rich_text` -> `rich_text_preformatted` or inline `style.code: true`).
 * Unlike `event.text`, Slack's `rich_text_preformatted` preserves `<tag>`, `&lt;`, `&amp;`,
 * quotes, Windows backslashes, URLs, Emoji, and nested backticks without any mrkdwn mutation.
 */
export function extractStructuredCodeFromBlocks(
  blocks: readonly SlackBlock[] | undefined,
): { code: string; contextText: string } | null {
  if (!Array.isArray(blocks) || blocks.length === 0) return null;

  const codeCandidates: string[] = [];
  const contextParts: string[] = [];

  for (const block of blocks) {
    if (!block || block.type !== "rich_text" || !Array.isArray(block.elements)) continue;
    for (const el of block.elements) {
      if (!el) continue;
      if (el.type === "rich_text_preformatted" && Array.isArray(el.elements)) {
        const raw = el.elements
          .map((child: SlackRichTextElement) =>
            typeof child?.text === "string" ? child.text : typeof child?.url === "string" ? child.url : "",
          )
          .join("");
        const trimmed = raw.trim();
        if (trimmed) codeCandidates.push(trimmed);
      } else if (el.type === "rich_text_section" && Array.isArray(el.elements)) {
        const sectionContext: string[] = [];
        for (const child of el.elements) {
          if (!child) continue;
          if (child.type === "text" && child.style?.code && typeof child.text === "string") {
            const trimmed = child.text.trim();
            if (trimmed.startsWith("{") && trimmed.includes('"protocol"') && trimmed.includes("gww/")) {
              codeCandidates.push(trimmed);
              continue;
            }
          }
          if (typeof child.text === "string") {
            sectionContext.push(child.text);
          } else if (child.type === "link" && typeof child.url === "string") {
            sectionContext.push(child.text || child.url);
          }
        }
        const joined = sectionContext.join("").trim();
        if (joined) contextParts.push(joined);
      }
    }
  }

  // Prefer a code block that clearly declares a GWW protocol payload
  const selected =
    codeCandidates.find((c) => c.startsWith("{") && c.includes('"protocol"') && c.includes("gww/")) ??
    codeCandidates.find((c) => c.includes('"protocol"') && c.includes("gww/")) ??
    null;

  if (!selected) return null;
  return {
    code: selected,
    contextText: contextParts.join("\n").trim(),
  };
}

/**
 * Local fallback HTML-entity unescape used ONLY when a plain `event.text` message lacks
 * structured `event.blocks` (for example, legacy or synthetic unit test inputs).
 */
function decodeFallbackTextEntities(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/&(lt|gt|amp);/g, (_, ent: string) => (ent === "lt" ? "<" : ent === "gt" ? ">" : "&"));
}

export function extractSlackGwwRequest(
  rawSlackText: string,
  meta: {
    channelId: string;
    messageTs: string;
    threadTs?: string;
    boundWorkspace?: string;
    blocks?: readonly SlackBlock[];
  },
): ExtractedRequest {
  const syntheticSession = `slack:${meta.channelId}:${meta.threadTs ?? meta.messageTs}`;

  // Priority 1: Lossless structured extraction from Slack Block Kit (`rich_text_preformatted` / inline code)
  const structured = extractStructuredCodeFromBlocks(meta.blocks);
  let extracted: ExtractedRequest;

  if (structured) {
    extracted = parseGwwRequestPayload(structured.code, structured.contextText, {
      issueNumber: 0,
      commentId: null,
    });
  } else {
    // Priority 2: Fallback to `event.text` standard code blocks (` ```json ` / ` ```{...}``` ` / inline `` `{...}` ``)
    const fallbackText = decodeFallbackTextEntities(rawSlackText);
    if (/```gww-response\b/i.test(fallbackText)) {
      return { kind: "response" };
    }
    extracted = extractGwwRequest(fallbackText, {
      issueNumber: 0,
      commentId: null,
    });
  }

  if (extracted.kind !== "request") {
    return extracted;
  }

  // Ensure deterministic request_id & session_id for Slack turns when omitted
  const defaultReqId = `slk-${meta.channelId}-${meta.messageTs.replace(".", "")}-${extracted.request.body_sha256.slice(0, 8)}`;
  const reqWithIds: GwwNormalizedRequest = {
    ...extracted.request,
    request_id: extracted.request.request_id.startsWith("issue-0-") ? defaultReqId : extracted.request.request_id,
    session_id: extracted.request.session_id === "issue-0" ? syntheticSession : extracted.request.session_id,
  };

  const policied = applyChannelWorkspacePolicy(reqWithIds, meta.boundWorkspace);
  if (!policied.ok) {
    return {
      kind: "invalid",
      error: policied.error,
      raw_block: (structured?.code ?? rawSlackText).slice(0, 500),
      body_sha256: extracted.request.body_sha256,
    };
  }
  return { kind: "request", request: policied.request };
}

function buildSummaryLines(response: GwwResponse, channelName?: string): string[] {
  const badge =
    response.status === "succeeded"
      ? "SUCCEEDED"
      : response.status === "running_async"
        ? "RUNNING_ASYNC"
      : response.status === "partial"
        ? "PARTIAL"
        : response.status === "rejected"
          ? "REJECTED"
          : response.status === "interrupted"
            ? "INTERRUPTED"
            : "FAILED";

  const okCount = response.steps.filter((s) => s.status === "succeeded").length;
  const headerLines: string[] = [
    `${badge} · ${response.request_id} · ${response.duration_ms}ms · ${okCount}/${response.steps.length} ok${channelName ? ` · ${channelName}` : ""}`,
  ];

  for (const s of response.steps.slice(0, 8)) {
    const tags: string[] = [];
    if (s.exit_code !== undefined && s.exit_code !== null) tags.push(`exit=${s.exit_code}`);
    if (s.blob_id) tags.push(`blob:${s.blob_id}`);
    if (s.job_id) tags.push(`job:${s.job_id}`);
    if (s.error) tags.push(`err:${s.error.slice(0, 60).replace(/\n/g, " ")}`);
    headerLines.push(`• ${s.id} ${s.op} (${s.status}, ${s.duration_ms}ms)${tags.length ? ` — ${tags.join(", ")}` : ""}`);
  }
  if (response.steps.length > 8) {
    headerLines.push(`• +${response.steps.length - 8} more steps in JSON`);
  }
  if (response.slack_files && response.slack_files.length > 0) {
    headerLines.push(
      `Files: ${response.slack_files.map((f) => `${f.filename} (${f.file_id}, ${Math.round(f.size_bytes / 1024)}KB)`).join(", ")}`,
    );
  }
  return headerLines;
}

type SlackRoute = {channelId?:string;threadTs?:string};
type WireReplyOptions = SlackRoute & {channelName?:string;maxChars?:number;maxWireBytes?:number;materializeBlob?:BlobMaterializer};
export function slackWirePayload(channel:string,text:string,threadTs?:string,blocks?:KnownBlock[]) {
  return {channel,text,...(blocks?.length?{blocks}:{}),thread_ts:threadTs,mrkdwn:!blocks?.length,unfurl_links:false,unfurl_media:false};
}
function renderWire(response:GwwResponse,opts:WireReplyOptions):FormattedSlackReply {
  const text=buildSummaryLines(response,opts.channelName).join("\n"),json=JSON.stringify(response).replace(/\uFEFF/g, "\\uFEFF");
  const blocks:KnownBlock[]=[{type:"rich_text",elements:[
    {type:"rich_text_section",elements:[{type:"text",text}]},
    {type:"rich_text_preformatted",border:0,elements:[{type:"text",text:json}]}
  ]}];
  return {text,blocks,json,response};
}
export function serializedSlackWire(reply:FormattedSlackReply,opts:SlackRoute={}):string {
  return JSON.stringify(slackWirePayload(opts.channelId??"C0000000000",reply.text,opts.threadTs,reply.blocks));
}
function rawDynamicOutput(output:unknown):string {
  if(typeof output==="string"){
    try{const v=JSON.parse(output);if(v&&typeof v.job_id==="string"&&typeof v.output==="string")return v.output;}catch{}
    return output;
  }
  return JSON.stringify(output)??"";
}
export function formatSlackResponseBlocks(response:GwwResponse,opts:WireReplyOptions={}):FormattedSlackReply {
  const max=opts.maxWireBytes??opts.maxChars??MAX_WIRE_BYTES;
  const r:GwwResponse=structuredClone(response);
  const plans=response.steps.map(getReadPlan);
  const originals=r.steps.map(s=>({output:s.output,preview:s.preview}));
  const pending:number[]=[];
  for(let i=0;i<r.steps.length;i++){
    const s=r.steps[i]!;
    delete s.blobs; // canonical references live in response.blobs
    if(plans[i] || (!NON_SPILLABLE_OPS.has(s.op)&&s.spillable!==false&&(s.output!==undefined||s.preview!==undefined))){
      pending.push(i);delete s.output;delete s.preview;
    }
  }
  const render=()=>renderWire(r,opts);
  const serialize=()=>serializedSlackWire(render(),opts);
  const size=()=>Buffer.byteLength(serialize(),"utf8");
  const ensure=()=>{if(size()>max)throw new WireBudgetError("Response skeleton exceeds "+max+" wire bytes");};
  ensure();
  // Materialize dynamic results before packing reads. A stored blob is reused on retry.
  const order=[...pending.filter(i=>!plans[i]),...pending.filter(i=>plans[i])];
  for(let n=0;n<order.length;n++){
    const i=order[n]!,s=r.steps[i]!,original=originals[i]!;
    const left=order.length-n;
    let cap=size()+Math.floor((max-size())/left);
    const trial=(value:unknown)=>{
      const before=s.output;s.output=value;
      try{return serialize();}finally{s.output=before;}
    };
    const plan=plans[i];
    if(plan){
      s.spillable=false;
      s.output=plan({maxWireBytes:cap,serialize:trial});
      ensure();continue;
    }
    s.output=original.output;s.preview=original.preview;
    if(size()<=cap)continue;
    delete s.output;delete s.preview;
    const value=original.output??original.preview;
    const raw=rawDynamicOutput(value);
    let blob=s.blob_id?r.blobs.find(b=>b.blob_id===s.blob_id):undefined;
    if(!blob || blob.encoding==="binary"){
      if(!opts.materializeBlob)throw new WireBudgetError("Spill requires durable BlobStore: "+s.id);
      blob=opts.materializeBlob({requestId:r.request_id,stepId:s.id,text:raw,mimeType:"text/plain"});
      r.blobs.push(blob);s.blob_id=blob.blob_id;
    }
    s.spillable=true;s.truncated=true;
    cap=size()+Math.floor((max-size())/left);
    if(sha256Hex(Buffer.from(raw,"utf8"))===blob.sha256){
      s.output=spillSummary(new TextSource(raw),blob.blob_id,blob.sha256,{maxWireBytes:cap,serialize:trial});
    }else{
      const old=(typeof value==="object"&&value!==null?value:{}) as Record<string,unknown>;
      const totalLines=typeof blob.total_lines==="number"?blob.total_lines:(typeof old.total_lines==="number"?old.total_lines:null);
      const totalBytes=blob.size_bytes;
      const syncCoords=(headPreview:string,tailPreview:string)=>{
        const h=Buffer.byteLength(headPreview,"utf8");
        const t=Math.max(h,totalBytes-Buffer.byteLength(tailPreview,"utf8"));
        const hs=headPreview?new TextSource(headPreview):null;
        const headEndLine=hs?hs.totalLines:null;
        const hasGap=h<t;
        const nextLine=!hasGap?null:(!hs?1:(headPreview.endsWith("\n")?hs.totalLines+1:hs.totalLines));
        const nextByteOffset=nextLine===null?null:(!hs||headPreview.endsWith("\n")?0:h-hs.lineStart(hs.totalLines));
        let tailStartLine:number|null=null;
        if(totalLines!==null&&tailPreview){
          let nl=0;
          for(let k=0;k<tailPreview.length-1;k++)if(tailPreview.charCodeAt(k)===10)nl++;
          tailStartLine=Math.max(1,totalLines-nl);
        }
        return {
          blob_id:blob.blob_id,total_lines:totalLines,total_bytes:totalBytes,sha256:blob.sha256,
          head_preview:headPreview,tail_preview:tailPreview,
          head_end_line:headEndLine,head_end_byte:h,
          next_line:nextLine,next_byte_offset:nextByteOffset,
          tail_start_line:tailStartLine,tail_start_byte:t,omitted_bytes:Math.max(0,t-h),
        };
      };
      let hp=typeof old.head_preview==="string"?old.head_preview:"";
      let tp=typeof old.tail_preview==="string"?old.tail_preview:"";
      s.output=syncCoords(hp,tp);
      while(size()>cap&&(hp||tp)){
        const hChars=Array.from(hp),tChars=Array.from(tp);
        hp=hChars.slice(0,Math.floor(hChars.length*.75)).join("");
        tp=tChars.slice(Math.ceil(tChars.length*.25)).join("");
        s.output=syncCoords(hp,tp);
      }
      if(size()>cap)throw new WireBudgetError("Spill metadata exceeds frame allocation: "+s.id);
    }
    ensure();
  }
  ensure();
  return render();
}

export function formatSlackResponseMessage(
  response: GwwResponse,
  opts: { channelName?: string; maxChars?: number; materializeBlob?: BlobMaterializer },
): string {
  const maxChars = Math.min(12000, Math.max(1000, opts.maxChars ?? 3500));
  const formatted = formatSlackResponseBlocks(response, {
    ...opts,
    maxChars: Math.max(1000, maxChars - 16),
  });
  const safeJson = formatted.json.replace(/```/g, "\\u0060\\u0060\\u0060");
  return `${formatted.text}\n\`\`\`json\n${safeJson}\n\`\`\``;
}
