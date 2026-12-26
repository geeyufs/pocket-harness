import { compressImageBase64Async } from "../imageCompress.js";
import { truncateMiddle } from "../tools.js";
import type { McpCallOutcome, ToolContent, ToolKind, WireImage } from "../types.js";
import { checkMcpImage, isRecord, MAX_ACP_TEXT, MAX_MCP_ACP_BLOCKS, MAX_MCP_ACP_TEXT_CHARS, MAX_MCP_RAW_OUTPUT_CHARS, MAX_MCP_RESULT_IMAGE_CHARS, MAX_MODEL_TOOL_TEXT, type McpRemoteTool } from "./types.js";

function boundMcpRawOutput(value: unknown): unknown {
  let budget = MAX_MCP_RAW_OUTPUT_CHARS;
  const seen = new WeakSet<object>();
  const visit = (item: unknown, depth: number): unknown => {
    if (budget <= 0 || depth > 20) return "[truncated]";
    if (typeof item === "string") {
      const allowed = Math.max(0, budget);
      budget -= Math.min(item.length, allowed) + 4;
      return item.length > allowed ? `${item.slice(0, Math.max(0, allowed - 15))}...[truncated]` : item;
    }
    if (item === null || typeof item !== "object") { budget -= 16; return item; }
    if (seen.has(item)) return "[circular]";
    seen.add(item);
    if (Array.isArray(item)) {
      const result: unknown[] = [];
      for (const entry of item) {
        if (budget <= 0 || result.length >= 1000) { result.push("[truncated]"); break; }
        budget -= 2;
        result.push(visit(entry, depth + 1));
      }
      seen.delete(item);
      return result;
    }
    const result: Record<string, unknown> = {};
    let count = 0;
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      if (budget <= 0 || count++ >= 1000 || key.length > budget) { result._truncated = true; break; }
      budget -= key.length + 4;
      Object.defineProperty(result, key, { value: visit((item as Record<string, unknown>)[key], depth + 1), enumerable: true, writable: true, configurable: true });
    }
    seen.delete(item);
    return result;
  };
  const bounded = visit(value, 0);
  const serialized = JSON.stringify(bounded);
  if (serialized === undefined || serialized.length <= MAX_MCP_RAW_OUTPUT_CHARS) return bounded;
  // The preview is itself a JSON string, so quotes, backslashes and control
  // characters can expand again when the result is persisted.
  let low = 0;
  let high = Math.min(serialized.length, MAX_MCP_RAW_OUTPUT_CHARS);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = { truncated: true, preview: serialized.slice(0, middle) };
    if (JSON.stringify(candidate).length <= MAX_MCP_RAW_OUTPUT_CHARS) low = middle;
    else high = middle - 1;
  }
  return { truncated: true, preview: serialized.slice(0, low) };
}

export function boundMcpOutcome(outcome: McpCallOutcome): McpCallOutcome {
  let imageChars = 0;
  let imagesOmitted = false;
  const images = outcome.images?.filter((image) => {
    if (imageChars + image.data.length > MAX_MCP_RESULT_IMAGE_CHARS) { imagesOmitted = true; return false; }
    imageChars += image.data.length;
    return true;
  });
  let acpImageChars = 0;
  let acpTextChars = 0;
  let contentOmitted = false;
  const acpContent: ToolContent[] = [];
  for (const block of outcome.acpContent ?? []) {
    if (acpContent.length >= MAX_MCP_ACP_BLOCKS) { contentOmitted = true; break; }
    if (block.type === "content" && block.content.type === "image") {
      if (acpImageChars + block.content.data.length > MAX_MCP_RESULT_IMAGE_CHARS) { contentOmitted = true; continue; }
      acpImageChars += block.content.data.length;
      acpContent.push(block);
    } else if (block.type === "content" && block.content.type === "text") {
      const remaining = MAX_MCP_ACP_TEXT_CHARS - acpTextChars;
      if (remaining <= 0) { contentOmitted = true; continue; }
      const text = block.content.text.slice(0, remaining);
      if (text.length < block.content.text.length) contentOmitted = true;
      acpTextChars += text.length;
      acpContent.push({ type: "content", content: { type: "text", text } });
    } else {
      // Direct MCP conversion produces content blocks; do not persist unbounded extras.
      contentOmitted = true;
    }
  }
  if (contentOmitted) acpContent.push({ type: "content", content: { type: "text", text: "[Additional MCP content omitted due to result limits.]" } });
  const text = imagesOmitted
    ? truncateMiddle(`${outcome.text}\n[Additional MCP images omitted due to result limits.]`, MAX_MODEL_TOOL_TEXT)
    : outcome.text;
  return {
    ...outcome,
    text,
    ...(outcome.rawOutput === undefined ? {} : { rawOutput: boundMcpRawOutput(outcome.rawOutput) }),
    ...(outcome.acpContent === undefined ? {} : { acpContent }),
    ...(outcome.images === undefined ? {} : { images }),
  };
}

export async function convertMcpCallResult(
  rawResult: unknown,
  toolName: string,
  signal?: AbortSignal,
): Promise<McpCallOutcome> {
  const result = isRecord(rawResult) ? rawResult : {};
  const content = Array.isArray(result.content) ? result.content : [];
  const textParts: string[] = [];
  const acpContent: ToolContent[] = [];
  const images: WireImage[] = [];

  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
      acpContent.push({
        type: "content",
        content: { type: "text", text: truncateMiddle(block.text, MAX_ACP_TEXT) },
      });
    } else if (block.type === "image" && typeof block.data === "string") {
      const mimeType = typeof block.mimeType === "string" ? block.mimeType : "image/png";
      const omitted = checkMcpImage(block.data, mimeType);
      if (omitted !== undefined) {
        textParts.push(omitted);
        acpContent.push({ type: "content", content: { type: "text", text: omitted } });
      } else {
        const compressed = await compressImageBase64Async(block.data, mimeType, { signal });
        textParts.push(
          compressed.note === undefined
            ? `[image returned: ${compressed.mimeType}]`
            : `[image returned: ${compressed.mimeType}] ${compressed.note}`,
        );
        images.push({ mimeType: compressed.mimeType, data: compressed.data });
        acpContent.push({
          type: "content",
          content: { type: "image", data: compressed.data, mimeType: compressed.mimeType },
        });
      }
    } else if (block.type === "audio") {
      const mimeType = typeof block.mimeType === "string" ? block.mimeType : "audio";
      textParts.push(`[audio returned: ${mimeType}]`);
    } else if (block.type === "resource" && isRecord(block.resource)) {
      const resource = block.resource;
      const uri = typeof resource.uri === "string" ? resource.uri : "resource";
      if (typeof resource.text === "string") {
        const text = `[Resource: ${uri}]\n${resource.text}`;
        textParts.push(text);
        acpContent.push({
          type: "content",
          content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT) },
        });
      } else if (typeof resource.blob === "string") {
        const mimeType = typeof resource.mimeType === "string" ? resource.mimeType : "binary";
        if (mimeType.toLowerCase().startsWith("image/")) {
          const omitted = checkMcpImage(resource.blob, mimeType);
          if (omitted !== undefined) {
            textParts.push(omitted);
            acpContent.push({ type: "content", content: { type: "text", text: omitted } });
          } else {
            const compressed = await compressImageBase64Async(resource.blob, mimeType, { signal });
            textParts.push(
              compressed.note === undefined
                ? `[Image resource: ${uri} (${compressed.mimeType})]`
                : `[Image resource: ${uri} (${compressed.mimeType})] ${compressed.note}`,
            );
            images.push({ mimeType: compressed.mimeType, data: compressed.data });
            acpContent.push({
              type: "content",
              content: { type: "image", mimeType: compressed.mimeType, data: compressed.data },
            });
          }
        } else {
          textParts.push(`[Binary resource: ${uri} (${mimeType})]`);
        }
      }
    } else if (block.type === "resource_link") {
      const uri = typeof block.uri === "string" ? block.uri : "resource";
      const name = typeof block.name === "string" ? block.name : uri;
      textParts.push(`[Resource link: ${name}] ${uri}`);
    }
  }

  if (textParts.length === 0 && result.structuredContent !== undefined) {
    try {
      textParts.push(JSON.stringify(result.structuredContent, null, 2));
    } catch {
      textParts.push(String(result.structuredContent));
    }
  }
  const isError = result.isError === true;
  let text = textParts.join("\n\n").trim();
  if (text.length === 0) {
    text = isError
      ? `Error: ${toolName} failed with no error text.`
      : `${toolName} completed with no text output.`;
  }
  const boundedText = truncateMiddle(text, MAX_MODEL_TOOL_TEXT);
  if (acpContent.length === 0) {
    acpContent.push({
      type: "content",
      content: { type: "text", text: truncateMiddle(boundedText, MAX_ACP_TEXT) },
    });
  }
  return {
    text: boundedText,
    isError,
    rawOutput:
      result.structuredContent !== undefined
        ? result.structuredContent
        : { text: truncateMiddle(boundedText, 10_000) },
    acpContent,
    ...(images.length > 0 ? { images } : {}),
  };
}

export function textOutcome(text: string, rawOutput?: unknown, isError = false): McpCallOutcome {
  const bounded = truncateMiddle(text, MAX_MODEL_TOOL_TEXT);
  return boundMcpOutcome({
    text: bounded,
    isError,
    rawOutput: rawOutput ?? { text: truncateMiddle(bounded, 10_000) },
    acpContent: [
      {
        type: "content",
        content: { type: "text", text: truncateMiddle(bounded, MAX_ACP_TEXT) },
      },
    ],
  });
}

export async function convertResourceReadResult(
  rawResult: unknown,
  uri: string,
  signal?: AbortSignal,
): Promise<McpCallOutcome> {
  const result = isRecord(rawResult) ? rawResult : {};
  const contents = Array.isArray(result.contents) ? result.contents : [];
  const textParts: string[] = [];
  const acpContent: ToolContent[] = [];
  const images: WireImage[] = [];
  const sanitizedContents: unknown[] = [];
  let sanitized = false;
  for (const block of contents) {
    if (!isRecord(block)) {
      sanitizedContents.push(block);
      continue;
    }
    const blockUri = typeof block.uri === "string" ? block.uri : uri;
    const mimeType = typeof block.mimeType === "string" ? block.mimeType : undefined;
    if (typeof block.text === "string") {
      sanitizedContents.push(block);
      const text = `[Resource: ${blockUri}${mimeType === undefined ? "" : ` (${mimeType})`}]\n${block.text}`;
      textParts.push(text);
      acpContent.push({
        type: "content",
        content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT) },
      });
    } else if (typeof block.blob === "string") {
      if (mimeType !== undefined && mimeType.toLowerCase().startsWith("image/")) {
        const omitted = checkMcpImage(block.blob, mimeType);
        if (omitted !== undefined) {
          sanitized = true;
          sanitizedContents.push({ uri: blockUri, mimeType, text: omitted });
          textParts.push(omitted);
          acpContent.push({ type: "content", content: { type: "text", text: omitted } });
        } else {
          const compressed = await compressImageBase64Async(block.blob, mimeType, { signal });
          if (compressed.converted) {
            sanitized = true;
            sanitizedContents.push({ ...block, mimeType: compressed.mimeType, blob: compressed.data });
          } else {
            sanitizedContents.push(block);
          }
          images.push({ mimeType: compressed.mimeType, data: compressed.data });
          const note =
            compressed.note === undefined
              ? `[Image resource: ${blockUri} (${compressed.mimeType})]`
              : `[Image resource: ${blockUri} (${compressed.mimeType})] ${compressed.note}`;
          textParts.push(note);
          acpContent.push({
            type: "content",
            content: { type: "image", mimeType: compressed.mimeType, data: compressed.data },
          });
        }
      } else {
        sanitizedContents.push(block);
        const label = mimeType ?? "binary";
        textParts.push(`[Binary resource: ${blockUri} (${label}, ${block.blob.length} base64 chars)]`);
      }
    } else {
      sanitizedContents.push(block);
    }
  }
  if (textParts.length === 0) textParts.push(`Resource ${uri} returned no content.`);
  const text = textParts.join("\n\n");
  return {
    text: truncateMiddle(text, MAX_MODEL_TOOL_TEXT),
    isError: false,
    rawOutput: sanitized ? { ...result, contents: sanitizedContents } : result,
    acpContent:
      acpContent.length > 0
        ? acpContent
        : [
            {
              type: "content",
              content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT) },
            },
          ],
    ...(images.length > 0 ? { images } : {}),
  };
}

export async function convertPromptResult(
  rawResult: unknown,
  name: string,
  signal?: AbortSignal,
): Promise<McpCallOutcome> {
  const result = isRecord(rawResult) ? rawResult : {};
  const messages = Array.isArray(result.messages) ? result.messages : [];
  const parts: string[] = [`Prompt ${name}:`];
  const images: WireImage[] = [];
  const sanitizedMessages: unknown[] = [];
  let sanitized = false;
  for (const message of messages) {
    if (!isRecord(message)) {
      sanitizedMessages.push(message);
      continue;
    }
    const role = typeof message.role === "string" ? message.role : "user";
    const content = message.content;
    if (typeof content === "string") {
      sanitizedMessages.push(message);
      parts.push(`${role}:\n${content}`);
      continue;
    }
    if (!isRecord(content)) {
      sanitizedMessages.push(message);
      continue;
    }
    if (content.type === "text" && typeof content.text === "string") {
      sanitizedMessages.push(message);
      parts.push(`${role}:\n${content.text}`);
    } else if (content.type === "image" && typeof content.data === "string") {
      const mimeType = typeof content.mimeType === "string" ? content.mimeType : "image/png";
      const omitted = checkMcpImage(content.data, mimeType);
      if (omitted !== undefined) {
        sanitized = true;
        sanitizedMessages.push({ ...message, content: { type: "text", text: omitted } });
        parts.push(`${role}:\n${omitted}`);
      } else {
        const compressed = await compressImageBase64Async(content.data, mimeType, { signal });
        if (compressed.converted) {
          sanitized = true;
          sanitizedMessages.push({
            ...message,
            content: { ...content, mimeType: compressed.mimeType, data: compressed.data },
          });
        } else {
          sanitizedMessages.push(message);
        }
        images.push({ mimeType: compressed.mimeType, data: compressed.data });
        parts.push(
          compressed.note === undefined
            ? `${role}:\n[image: ${compressed.mimeType}]`
            : `${role}:\n[image: ${compressed.mimeType}] ${compressed.note}`,
        );
      }
    } else if (content.type === "resource" && isRecord(content.resource)) {
      const resource = content.resource;
      const uri = typeof resource.uri === "string" ? resource.uri : "resource";
      if (typeof resource.text === "string") {
        sanitizedMessages.push(message);
        parts.push(`${role}:\n[Resource: ${uri}]\n${resource.text}`);
      } else if (
        typeof resource.blob === "string" &&
        typeof resource.mimeType === "string" &&
        resource.mimeType.toLowerCase().startsWith("image/")
      ) {
        const omitted = checkMcpImage(resource.blob, resource.mimeType);
        if (omitted !== undefined) {
          sanitized = true;
          sanitizedMessages.push({
            ...message,
            content: {
              type: "resource",
              resource: { uri, mimeType: resource.mimeType, text: omitted },
            },
          });
          parts.push(`${role}:\n${omitted}`);
        } else {
          const compressed = await compressImageBase64Async(resource.blob, resource.mimeType, { signal });
          if (compressed.converted) {
            sanitized = true;
            sanitizedMessages.push({
              ...message,
              content: {
                ...content,
                resource: { ...resource, mimeType: compressed.mimeType, blob: compressed.data },
              },
            });
          } else {
            sanitizedMessages.push(message);
          }
          images.push({ mimeType: compressed.mimeType, data: compressed.data });
          parts.push(
            compressed.note === undefined
              ? `${role}:\n[image: ${compressed.mimeType}]`
              : `${role}:\n[image: ${compressed.mimeType}] ${compressed.note}`,
          );
        }
      } else {
        sanitizedMessages.push(message);
      }
    } else {
      sanitizedMessages.push(message);
    }
  }
  const text = parts.join("\n\n");
  return {
    text: truncateMiddle(text, MAX_MODEL_TOOL_TEXT),
    isError: false,
    rawOutput: sanitized ? { ...result, messages: sanitizedMessages } : result,
    acpContent: [
      {
        type: "content",
        content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT) },
      },
    ],
    ...(images.length > 0 ? { images } : {}),
  };
}

export function sanitizeToolName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_-]/gu, "_");
  return cleaned.length > 0 ? cleaned : "tool";
}

export function limitToolName(name: string): string {
  return name.length <= 64 ? name : name.slice(0, 64);
}

export function uniqueModelToolName(base: string, reserved: ReadonlySet<string>): string {
  let candidate = limitToolName(base);
  let suffix = 2;
  while (reserved.has(candidate)) {
    const tail = `_${suffix++}`;
    candidate = `${limitToolName(base).slice(0, 64 - tail.length)}${tail}`;
  }
  return candidate;
}

export function normalizeInputSchema(inputSchema: unknown): Record<string, unknown> {
  if (!isRecord(inputSchema)) {
    return { type: "object", properties: {} };
  }
  const schema: Record<string, unknown> = { ...inputSchema };
  delete schema.$schema;
  if (schema.type !== "object") {
    return { type: "object", properties: {} };
  }
  if (!isRecord(schema.properties)) {
    schema.properties = {};
  }
  return schema;
}

export function humanizeToolName(name: string): string {
  const spaced = name.replace(/[_-]+/gu, " ").trim();
  if (spaced.length === 0) return name;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function inferMcpToolKind(tool: McpRemoteTool): ToolKind {
  if (isRecord(tool.annotations) && tool.annotations.readOnlyHint === true) return "read";
  return /(^|_)(shell|terminal|exec|command)(_|$)/u.test(tool.name.toLowerCase()) ? "execute" : "other";
}
