import { formatTokenCount } from "../format.js";
import type { TokenUsage } from "../types.js";

export function formatTokenBreakdown(usage: TokenUsage): string {
  const parts: string[] = [];
  if (usage.inputTokens !== undefined) parts.push(`${formatTokenCount(usage.inputTokens)} in`);
  if (usage.outputTokens !== undefined) parts.push(`${formatTokenCount(usage.outputTokens)} out`);
  if (usage.thoughtTokens !== undefined && usage.thoughtTokens > 0) {
    parts.push(`${formatTokenCount(usage.thoughtTokens)} reasoning`);
  }
  if (usage.cachedReadTokens !== undefined && usage.cachedReadTokens > 0) {
    parts.push(`${formatTokenCount(usage.cachedReadTokens)} cached`);
  }
  if (usage.cachedWriteTokens !== undefined && usage.cachedWriteTokens > 0) {
    parts.push(`${formatTokenCount(usage.cachedWriteTokens)} cache write`);
  }
  const total = formatTokenCount(usage.totalTokens);
  return parts.length > 0 ? `${total} (${parts.join(", ")})` : total;
}

function normalizeSeparateInputLimit(
  size: number,
  inputLimit: number | undefined,
): number | undefined {
  if (inputLimit === undefined || !Number.isFinite(inputLimit)) return undefined;
  const rounded = Math.round(inputLimit);
  return rounded > 0 && rounded < size ? rounded : undefined;
}

export function formatContextUsagePercent(
  used: number,
  size: number,
  inputLimit?: number,
): string {
  const safeUsed = Math.max(0, Math.round(used));
  const safeSize = Math.max(1, Math.round(size));
  const totalPercent = Math.min(999, Math.round((safeUsed / safeSize) * 100));
  const separateInput = normalizeSeparateInputLimit(safeSize, inputLimit);
  if (separateInput === undefined) return `${totalPercent}%`;
  const inputPercent = Math.min(999, Math.round((safeUsed / separateInput) * 100));
  return `${totalPercent}% (${inputPercent}% input)`;
}

export function formatTurnTokenSummary(
  turnUsage: TokenUsage,
  sessionUsage?: TokenUsage,
  context?: { used: number; size: number; inputLimit?: number },
): string {
  const segments = [`turn: ${formatTokenBreakdown(turnUsage)}`];
  if (sessionUsage !== undefined && sessionUsage.totalTokens > turnUsage.totalTokens) {
    segments.push(`session: ${formatTokenCount(sessionUsage.totalTokens)} total`);
  }
  if (context !== undefined) {
    const safeUsed = Math.max(0, Math.round(context.used));
    const safeSize = Math.max(1, Math.round(context.size));
    const separateInput = normalizeSeparateInputLimit(safeSize, context.inputLimit);
    const contextText =
      separateInput === undefined
        ? `context: ${formatTokenCount(safeUsed)} / ${formatTokenCount(safeSize)}`
        : `context: ${formatTokenCount(safeUsed)} / ${formatTokenCount(safeSize)} — ${formatContextUsagePercent(safeUsed, safeSize, separateInput)}`;
    segments.push(contextText);
  }
  return `  [tokens] ${segments.join(" | ")}\n`;
}

export function formatUsageReport(options: {
  contextUsed?: number;
  contextWindow: number;
  inputLimit?: number;
  tokenUsage?: TokenUsage;
}): string {
  const used = Math.max(0, Math.round(options.contextUsed ?? 0));
  const size = Math.max(1, Math.round(options.contextWindow));
  const separateInput = normalizeSeparateInputLimit(size, options.inputLimit);
  const lines =
    separateInput === undefined
      ? [
          `context: ${formatTokenCount(used)} / ${formatTokenCount(size)} tokens (${formatContextUsagePercent(used, size)})`,
        ]
      : [
          `context: ${formatTokenCount(used)} / ${formatTokenCount(size)} tokens — ${formatContextUsagePercent(used, size, separateInput)}`,
          `  input limit: ${formatTokenCount(separateInput)} tokens`,
        ];
  const usage = options.tokenUsage;
  if (usage === undefined) {
    lines.push("session tokens: none recorded yet");
  } else {
    lines.push(`session tokens: ${formatTokenCount(usage.totalTokens)} total`);
    if (usage.inputTokens !== undefined) lines.push(`  input: ${formatTokenCount(usage.inputTokens)}`);
    if (usage.outputTokens !== undefined) lines.push(`  output: ${formatTokenCount(usage.outputTokens)}`);
    if (usage.thoughtTokens !== undefined && usage.thoughtTokens > 0) {
      lines.push(`  reasoning: ${formatTokenCount(usage.thoughtTokens)}`);
    }
    if (usage.cachedReadTokens !== undefined && usage.cachedReadTokens > 0) {
      lines.push(`  cached read: ${formatTokenCount(usage.cachedReadTokens)}`);
    }
    if (usage.cachedWriteTokens !== undefined && usage.cachedWriteTokens > 0) {
      lines.push(`  cached write: ${formatTokenCount(usage.cachedWriteTokens)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface Choice {
  value: string;
  label: string;
}

export function extractChoices(property: Record<string, unknown>): Choice[] {
  const choices: Choice[] = [];
  if (Array.isArray(property.oneOf)) {
    for (const entry of property.oneOf) {
      if (!isRecord(entry) || typeof entry.const !== "string") continue;
      const label = typeof entry.title === "string" ? entry.title : entry.const;
      choices.push({ value: entry.const, label });
    }
  }
  if (choices.length > 0) return choices;
  if (Array.isArray(property.enum)) {
    for (const entry of property.enum) {
      if (typeof entry === "string") choices.push({ value: entry, label: entry });
    }
  }
  return choices;
}

export interface CliHostOptions {
  isTTY?: boolean;
  debug?: boolean;
  dataDir?: string;
}

export function sanitizeForTerminal(text: string): string {
  return text
    .replace(/\r\n/gu, "\n")
    .replace(
      /[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu,
      (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`,
    );
}

export function sliceCodePointSafe(text: string, start: number, end: number): number {
  let boundary = Math.min(end, text.length);
  if (boundary > start && boundary < text.length) {
    const code = text.charCodeAt(boundary - 1);
    // Avoid splitting a UTF-16 surrogate pair.
    if (code >= 0xd800 && code <= 0xdbff) {
      boundary -= 1;
    }
  }
  return boundary;
}

export function clipPreviewLine(line: string, maxChars = 240): string {
  if (line.length <= maxChars) return line;
  const half = Math.floor(maxChars / 2);
  const headEnd = sliceCodePointSafe(line, 0, half);
  let tailStart = line.length - half;
  if (tailStart > 0 && tailStart < line.length) {
    const code = line.charCodeAt(tailStart);
    if (code >= 0xdc00 && code <= 0xdfff) tailStart += 1;
  }
  const omitted = tailStart - headEnd;
  return `${line.slice(0, headEnd)} ... (${omitted} chars omitted) ... ${line.slice(tailStart)}`;
}
