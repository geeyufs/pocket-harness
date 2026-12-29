import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { compactTranscriptForStorage, MAX_PERSISTED_EVENT_CONTENT_BYTES, recordTranscriptEvent } from "../dist/acp/helpers.js";
import {
  COMPACTION_SYSTEM_PROMPT,
  DEFAULT_ARCHIVED_MESSAGE_LIMIT,
  MAX_ARCHIVED_IMAGE_CHARS,
  MAX_ARCHIVED_IMAGE_TOTAL_CHARS,
  archiveMessagesForStorage,
  assessCompactionBudgets,
  buildCompactionUserMessage,
  collectGroundingFacts,
  compactionThreshold,
  estimateMessageTokens,
  formatPostCompactionLiveState,
  resolvePrecomputeTrigger,
  resolveCompactionReserve,
  resolveKeepRecentTokens,
  resolveSummaryMaxTokens,
  resolveSummarySkillBudgets,
  selectCompactionTranscript,
  serializeTranscriptLevel,
  splitCompletedHistory,
  trimArchivedMessages,
  validateCompactionBudgetConfig,
  withConversationSummary,
} from "../dist/context.js";

test("compaction defaults scale from a 1,048,576 token window", async () => {
  const windowSize = 1_048_576;
  const reserve = resolveCompactionReserve(windowSize, undefined, undefined);
  assert.equal(reserve, Math.floor(windowSize * 0.15));
  assert.equal(compactionThreshold(windowSize, reserve), 891_290);
  const keep = resolveKeepRecentTokens(windowSize, undefined);
  assert.equal(keep, 65_536);
  assert.equal(resolveSummaryMaxTokens(windowSize, undefined), 32_768);
  assert.equal(resolveSummaryMaxTokens(windowSize, 100_000), 100_000);
  assert.equal(resolveSummaryMaxTokens(windowSize, "5%"), 52_428);
  assert.equal(resolveSummaryMaxTokens(windowSize, "10%"), 104_857);
  assert.equal(resolveKeepRecentTokens(windowSize, 12_345), 12_345);
  assert.equal(resolveCompactionReserve(100_000, "20%", undefined), 20_000);
  assert.equal(resolveCompactionReserve(100_000, 30_000, 40_000), 40_000);
  assert.equal(resolveSummaryMaxTokens(131_072, undefined), 4_096);
  assert.equal(resolvePrecomputeTrigger(65_536, 49_152), 45_876);
  assert.equal(resolvePrecomputeTrigger(1_048_576, 891_290), 838_862);
});

test("small windows use the percentage reserve unless the reply needs more room", () => {
  const windowSize = 16_384;
  const reserve = resolveCompactionReserve(windowSize, undefined, 2_048);
  assert.equal(reserve, 2_457);
  assert.equal(compactionThreshold(windowSize, reserve), 13_927);
  assert.equal(compactionThreshold(windowSize, resolveCompactionReserve(windowSize, undefined, 4_096)), 12_288);
  assert.equal(resolveCompactionReserve(windowSize, "25%", 2_048), 4_096);
});

test("summaryMaxTokens and keepRecentTokens are independently resolved and handle impossible budgets transparently", () => {
  const windowSize = 128_000;
  const reserve = resolveCompactionReserve(windowSize, undefined, undefined); // 19,200 (15%)
  const threshold = compactionThreshold(windowSize, reserve); // 108,800

  // Default summary size stays 3.125% (4,000) across zero, tiny, default, and large keepRecentTokens.
  for (const keepCfg of [0, 1, 500, undefined, "25%"]) {
    const keep = resolveKeepRecentTokens(windowSize, keepCfg);
    const summary = resolveSummaryMaxTokens(windowSize, undefined);
    assert.equal(summary, 4_000);
    const assessed = assessCompactionBudgets({
      windowSize,
      threshold,
      keepRecentTokens: keep,
      summaryMaxTokens: summary,
      mandatoryTokens: 10_000,
    });
    assert.equal(assessed.summaryMaxTokens, 4_000);
    assert.equal(assessed.warning, undefined);
  }

  // Explicit 5% and 10% presets are honored in full regardless of keepRecentTokens (0, 1, 500, or 25%).
  assert.equal(resolveSummaryMaxTokens(windowSize, "5%"), 6_400);
  assert.equal(resolveSummaryMaxTokens(windowSize, "10%"), 12_800);
  for (const keepTokens of [0, 1, 500, 32_000]) {
    const assessed = assessCompactionBudgets({
      windowSize,
      threshold,
      keepRecentTokens: keepTokens,
      summaryMaxTokens: 12_800,
      mandatoryTokens: 10_000,
    });
    assert.equal(assessed.summaryMaxTokens, 12_800);
    assert.equal(assessed.warning, undefined);
  }

  // Impossible summary alone (exceeds threshold after mandatory instructions/tools/prompt) caps summary (with 1.15 tolerance) and kept history transparently.
  const impossibleSummary = assessCompactionBudgets({
    windowSize: 100_000,
    threshold: 83_616,
    keepRecentTokens: 6_250,
    summaryMaxTokens: 90_000,
    mandatoryTokens: 20_000,
  });
  assert.equal(impossibleSummary.usableHistoryBudget, 63_616);
  assert.equal(impossibleSummary.summaryMaxTokens, 55_318);
  assert.equal(impossibleSummary.keepRecentTokens, 0);
  assert.ok(20_000 + Math.ceil(impossibleSummary.summaryMaxTokens * 1.15) + impossibleSummary.keepRecentTokens <= 83_616);
  assert.match(impossibleSummary.warning ?? "", /capping summary target to 55318 tokens and kept recent history to 0 tokens/i);

  // Tight mandatory overhead between threshold and input ceiling uses remaining room below windowSize instead of collapsing to 1.
  const tightMandatory = assessCompactionBudgets({
    windowSize: 100_000,
    threshold: 83_616,
    keepRecentTokens: 0,
    summaryMaxTokens: 4_000,
    mandatoryTokens: 88_000,
  });
  assert.equal(tightMandatory.usableHistoryBudget, 12_000);
  assert.equal(tightMandatory.summaryMaxTokens, 4_000);
  assert.equal(tightMandatory.keepRecentTokens, 0);
  assert.equal(tightMandatory.warning, undefined);

  // Combined keep + summary exceeding available room enforces the combined ceiling by capping kept recent history first.
  const combinedOverflow = assessCompactionBudgets({
    windowSize: 100_000,
    threshold: 83_616,
    keepRecentTokens: 50_000,
    summaryMaxTokens: 20_000,
    mandatoryTokens: 20_000,
  });
  assert.equal(combinedOverflow.summaryMaxTokens, 20_000);
  assert.equal(combinedOverflow.keepRecentTokens, 40_616);
  assert.ok(20_000 + Math.ceil(combinedOverflow.summaryMaxTokens * 1.15) + combinedOverflow.keepRecentTokens <= 83_616);
  assert.match(combinedOverflow.warning ?? "", /capping kept recent history to 40616 tokens/i);

  // Oversized summary request (200k on 100k window with 1-token reserve) reports original requested value and enforces tolerance.
  const oversizedRaw = assessCompactionBudgets({
    windowSize: 100_000,
    threshold: 99_999,
    keepRecentTokens: 0,
    summaryMaxTokens: 200_000,
    mandatoryTokens: 0,
  });
  assert.equal(oversizedRaw.summaryMaxTokens, 86_955);
  assert.ok(Math.ceil(oversizedRaw.summaryMaxTokens * 1.15) <= 99_999);
  assert.match(oversizedRaw.warning ?? "", /summaryMaxTokens \(200000\).*capping summary target to 86955/i);

  // Shared-window output reserve (maxInputTokens = 80k on 100k window) must never be consumed when mandatory >= threshold.
  const outputReservedExceeded = assessCompactionBudgets({
    windowSize: 100_000,
    maxInputTokens: 80_000,
    threshold: 80_000,
    keepRecentTokens: 6_250,
    summaryMaxTokens: 10_000,
    mandatoryTokens: 85_000,
  });
  assert.equal(outputReservedExceeded.usableHistoryBudget, 0);
  assert.equal(outputReservedExceeded.keepRecentTokens, 0);
  assert.match(outputReservedExceeded.warning ?? "", /80000-token input budget/i);

  const outputReservedFallback = assessCompactionBudgets({
    windowSize: 100_000,
    maxInputTokens: 80_000,
    threshold: 70_000,
    keepRecentTokens: 6_000,
    summaryMaxTokens: 4_000,
    mandatoryTokens: 74_000,
  });
  assert.equal(outputReservedFallback.usableHistoryBudget, 6_000);
  assert.equal(outputReservedFallback.summaryMaxTokens, 4_000);
  assert.equal(outputReservedFallback.keepRecentTokens, 1_400);
  assert.ok(74_000 + Math.ceil(outputReservedFallback.summaryMaxTokens * 1.15) + outputReservedFallback.keepRecentTokens <= 80_000);

  // Config-level cross-field validation accepts 5%/10% presets and rejects impossible combinations with raw requested numbers.
  assert.deepEqual(
    validateCompactionBudgetConfig({ keepRecentTokens: 0, summaryMaxTokens: "10%" }),
    [],
  );
  assert.deepEqual(
    validateCompactionBudgetConfig({
      contextWindow: 128_000,
      keepRecentTokens: "6.25%",
      summaryMaxTokens: "10%",
    }),
    [],
  );
  assert.ok(
    validateCompactionBudgetConfig({ keepRecentTokens: "60%", summaryMaxTokens: "40%" }).length > 0,
  );
  assert.ok(
    validateCompactionBudgetConfig({
      compactBuffer: "20%",
      keepRecentTokens: "50%",
      summaryMaxTokens: "30%",
    }).length > 0,
  );
  const rawTooLargeIssues = validateCompactionBudgetConfig({
    contextWindow: 100_000,
    summaryMaxTokens: 200_000,
  });
  assert.ok(rawTooLargeIssues.some((msg) => /200000 tokens/.test(msg)));
  assert.ok(
    validateCompactionBudgetConfig({
      contextWindow: 100_000,
      keepRecentTokens: 60_000,
      summaryMaxTokens: 30_000,
    }).length > 0,
  );
});

test("history split keeps whole recent turns and supports full compaction", async () => {
  const messages = [
    { role: "user", content: "first question" },
    { role: "assistant", content: "first answer" },
    { role: "user", content: "second question" },
    { role: "assistant", content: "second answer" },
  ];
  const secondTurnTokens = messages
    .slice(2)
    .reduce((total, message) => total + estimateMessageTokens(message), 0);
  const split = splitCompletedHistory(messages, secondTurnTokens);
  assert.deepEqual(split.older, messages.slice(0, 2));
  assert.deepEqual(split.recent, messages.slice(2));
  const smallTail = splitCompletedHistory(messages, secondTurnTokens - 1);
  assert.deepEqual(smallTail.older, messages);
  assert.deepEqual(smallTail.recent, []);
  const fullReset = splitCompletedHistory(messages, 0);
  assert.deepEqual(fullReset.older, messages);
  assert.deepEqual(fullReset.recent, []);

  // Learned tokenScale > 1 scales retained-turn measurements so dense providers don't overshoot keepRecentTokens.
  const scaledSplit = splitCompletedHistory(messages, secondTurnTokens, 2);
  assert.deepEqual(scaledSplit.older, messages);
  assert.deepEqual(scaledSplit.recent, []);
});

test("compaction transcript reduces in levels and adds grounding facts", async () => {
  const messages = [
    { role: "user", content: `Question ${"u".repeat(5_000)}` },
    {
      role: "assistant",
      content: "I will inspect files.",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: {
            name: "write_file",
            arguments: JSON.stringify({
              path: "src/example.ts",
              content: "x".repeat(5_000),
            }),
          },
        },
        {
          id: "call_2",
          type: "function",
          function: {
            name: "shell",
            arguments: JSON.stringify({ command: "npm test -- --runInBand" }),
          },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: `result ${"r".repeat(5_000)}` },
    { role: "tool", tool_call_id: "call_2", content: `tests ${"t".repeat(5_000)}` },
  ];
  const full = serializeTranscriptLevel(messages, "full");
  assert.ok(full.includes("x".repeat(5_000)));
  const clipped = serializeTranscriptLevel(messages, "outputs_clipped");
  assert.ok(!clipped.includes("r".repeat(5_000)));
  assert.match(clipped, /chars omitted/);
  const removed = serializeTranscriptLevel(messages, "outputs_removed");
  assert.ok(!removed.includes("r".repeat(1_000)));
  assert.equal(removed.includes("chars omitted"), true);
  const userOnly = serializeTranscriptLevel(messages, "user_only");
  assert.ok(userOnly.includes("Question"));
  assert.ok(!userOnly.includes("Assistant:"));
  assert.equal(serializeTranscriptLevel(messages, "omitted"), "[Earlier conversation omitted from the summary request.]");

  const reduced = selectCompactionTranscript(
    messages,
    undefined,
    undefined,
    1_000,
    100,
  );
  assert.notEqual(reduced.level, "full");
  assert.ok(reduced.text.length > 0);

  const facts = collectGroundingFacts(messages);
  assert.deepEqual(facts, [
    "write_file: src/example.ts",
    "shell: npm test -- --runInBand",
  ]);
  const userMessage = buildCompactionUserMessage({
    existingSummary: "previous summary",
    transcriptText: reduced.text,
    transcriptLevel: reduced.level,
    instructions: "preserve API names",
    groundingFacts: facts,
  });
  assert.match(userMessage, /previous summary/);
  assert.match(userMessage, /Grounding facts/);
  assert.match(userMessage, /write_file: src\/example\.ts/);
  assert.match(userMessage, /preserve API names/);
  assert.ok(COMPACTION_SYSTEM_PROMPT.includes("## User requests, follow-ups, goals, constraints"));
  assert.ok(!COMPACTION_SYSTEM_PROMPT.includes("## Goals and constraints"));
  assert.match(COMPACTION_SYSTEM_PROMPT, /Carry `## User requests, follow-ups, goals, constraints` forward/);
  assert.match(COMPACTION_SYSTEM_PROMPT, /supersedes or withdraws/);
  assert.match(COMPACTION_SYSTEM_PROMPT, /Do not treat tool attachments or tool results as user requests/);
  assert.match(COMPACTION_SYSTEM_PROMPT, /Distinguish verified changes from edits made after the last check/);
  assert.ok(COMPACTION_SYSTEM_PROMPT.includes("## Failed attempts and pitfalls"));
  assert.match(COMPACTION_SYSTEM_PROMPT, /source of truth/i);
  assert.match(COMPACTION_SYSTEM_PROMPT, /Do not copy the current todo list, background shell job list, subagent status list, or full skill instructions/);
  assert.ok(COMPACTION_SYSTEM_PROMPT.includes("## Open work"));
});

test("tool pruning protects the newest tokens, requires savings, and archives the original", async () => {
  const core = new HarnessCore({}, {});
  const oldOutput = "A".repeat(8_000);
  const newOutput = "B".repeat(12_000);
  const session = {
    systemPrompt: "sys",
    historySummary: undefined,
    archivedMessages: [],
    messages: [
      { role: "user", content: "current" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "old_call",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: "a" }) },
          },
          {
            id: "new_call",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: "b" }) },
          },
        ],
      },
      { role: "tool", tool_call_id: "old_call", content: oldOutput },
      { role: "tool", tool_call_id: "new_call", content: newOutput },
    ],
  };
  const changed = core.pruneOldToolOutputs(session, 3_000, [], {
    protectTokens: 2_500,
    minSavingsTokens: 200,
  });
  assert.equal(changed, true);
  assert.match(session.messages[2].content, /^\[Earlier tool output omitted/);
  assert.equal(session.messages[3].content, newOutput);
  assert.equal(session.archivedMessages.length, 1);
  assert.equal(session.archivedMessages[0].content, oldOutput);
});

test("tool pruning runs newest eligible outputs first to preserve the prompt cache prefix", async () => {
  const core = new HarnessCore({}, {});
  const oldOutput = "A".repeat(8_000);
  const midOutput = "B".repeat(8_000);
  const newOutput = "C".repeat(8_000);
  const session = {
    systemPrompt: "sys",
    historySummary: undefined,
    archivedMessages: [],
    messages: [
      { role: "user", content: "current" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "old_call",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: "a" }) },
          },
          {
            id: "mid_call",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: "b" }) },
          },
          {
            id: "new_call",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: "c" }) },
          },
        ],
      },
      { role: "tool", tool_call_id: "old_call", content: oldOutput },
      { role: "tool", tool_call_id: "mid_call", content: midOutput },
      { role: "tool", tool_call_id: "new_call", content: newOutput },
    ],
  };
  const initial = core.currentContextTokens(session, []);
  const changed = core.pruneOldToolOutputs(session, initial - 500, [], {
    protectTokens: 1_000,
    minSavingsTokens: 200,
  });
  assert.equal(changed, true);
  assert.equal(session.messages[2].content, oldOutput);
  assert.match(session.messages[3].content, /^\[Earlier tool output omitted/);
  assert.equal(session.messages[4].content, newOutput);
  assert.equal(session.archivedMessages.length, 1);
  assert.equal(session.archivedMessages[0].content, midOutput);
});

test("archived image payloads are bounded per image and per session", async () => {
  const small = {
    role: "user",
    content: [
      { type: "text", text: "see this" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
    ],
  };
  const huge = {
    role: "user",
    content: [
      { type: "image", mimeType: "image/jpeg", data: "A".repeat(MAX_ARCHIVED_IMAGE_CHARS + 1) },
    ],
  };
  const archived = archiveMessagesForStorage([], [small, huge]);
  assert.deepEqual(archived[0].content[1], { type: "image", mimeType: "image/png", data: "AAAA" });
  assert.equal(archived[0].content[0].text, "see this");
  assert.equal(archived[1].content[0].type, "text");
  assert.match(archived[1].content[0].text, /Archived image omitted/);
  assert.match(archived[1].content[0].text, /image\/jpeg/);
  assert.match(archived[1].content[0].text, /sha256: [0-9a-f]{16}/);

  const perImage = Math.floor(MAX_ARCHIVED_IMAGE_TOTAL_CHARS / 8);
  const many = Array.from({ length: 9 }, () => ({
    role: "user",
    content: [{ type: "image", mimeType: "image/png", data: "B".repeat(perImage) }],
  }));
  const firstEight = archiveMessagesForStorage([], many.slice(0, 8));
  for (let index = 0; index < 8; index++) {
    assert.equal(firstEight[index].content[0].type, "image");
  }
  const appended = archiveMessagesForStorage(firstEight, [many[8]]);
  assert.equal(appended[0].content[0].type, "text");
  assert.match(appended[0].content[0].text, /Archived image omitted/);

  const media = archiveMessagesForStorage([], [{ role: "user", content: [
    { type: "audio", mimeType: "audio/wav", data: "A".repeat(MAX_ARCHIVED_IMAGE_CHARS + 1) },
    { type: "file", mimeType: "application/pdf", data: "AAAA", filename: "x.pdf", uri: "file:///x.pdf" },
  ] }]);
  assert.match(media[0].content[0].text, /Archived audio omitted/);
  assert.equal(media[0].content[1].type, "file");

  const retentionCases = [
    { role: "user", content: "one" },
    { role: "assistant", content: "two" },
    { role: "user", content: "three" },
  ];
  assert.equal(trimArchivedMessages(retentionCases, 4), false);
  assert.equal(retentionCases.length, 3);
  assert.equal(trimArchivedMessages(retentionCases, 2), true);
  assert.deepEqual(
    retentionCases.map((message) => message.content),
    ["two", "three"],
  );
  const defaults = [1, 2, 3];
  assert.equal(DEFAULT_ARCHIVED_MESSAGE_LIMIT, 200);
  assert.equal(trimArchivedMessages(defaults, 2), true);
  assert.deepEqual(defaults, [2, 3]);
});

test("estimateMessageTokens scales audio and file attachments by decoded size", async () => {
  const imageMsg = {
    role: "user",
    content: [{ type: "image", mimeType: "image/png", data: "A".repeat(400_000) }],
  };
  const largeAudio = {
    role: "user",
    content: [{ type: "audio", mimeType: "audio/wav", data: "A".repeat(4_000_000) }],
  };
  const largePdf = {
    role: "user",
    content: [{ type: "file", mimeType: "application/pdf", data: "A".repeat(400_000), uri: "file:///a.pdf", filename: "a.pdf" }],
  };
  const largeTextFile = {
    role: "user",
    content: [{ type: "file", mimeType: "text/csv", data: "A".repeat(400_000), uri: "file:///a.csv", filename: "a.csv" }],
  };
  assert.ok(estimateMessageTokens(imageMsg) < 2_000);
  assert.ok(estimateMessageTokens(largeAudio) > 5_000);
  assert.ok(estimateMessageTokens(largePdf) > 15_000);
  assert.ok(estimateMessageTokens(largeTextFile) > estimateMessageTokens(largePdf));
  assert.ok(estimateMessageTokens(largePdf, 2) > estimateMessageTokens(largePdf, 1));
  assert.ok(estimateMessageTokens(largeAudio, 2) > estimateMessageTokens(largeAudio, 1));
});

test("withConversationSummary stays cache-stable while formatPostCompactionLiveState formats todos and capped jobs", async () => {
  assert.equal(withConversationSummary("base", undefined), "base");
  assert.equal(
    formatPostCompactionLiveState(undefined, {
      todos: [{ content: "should not appear without summary", status: "pending", priority: "high" }],
    }),
    undefined,
  );

  const manyJobs = [
    { id: "job_running", command: `node -e "${"x".repeat(400)}"`, status: "running", exitCode: null },
    {
      id: "job_started_first_finished_last",
      command: "echo long job",
      status: "completed",
      exitCode: 0,
      finishedAt: "2026-12-20T18:59:00.000Z",
    },
    ...Array.from({ length: 24 }, (_, index) => ({
      id: `job_done_${index + 1}`,
      command: `echo step ${index + 1}`,
      status: index % 2 === 0 ? "completed" : "failed",
      exitCode: index % 2 === 0 ? 0 : 2,
      finishedAt: `2026-12-20T18:${String(index + 1).padStart(2, "0")}:00.000Z`,
    })),
  ];

  const prompt = withConversationSummary("base", "## Open work\n- Finish merge", {
    trigger: "overflow",
    compactedAt: "2026-12-20T18:00:00.000Z",
    compactedMessageCount: 12,
    keptMessageCount: 3,
    keptTurnCount: 1,
    compactionCount: 2,
    prunedToolOutputs: true,
  });

  assert.match(
    prompt,
    /overflow recovery compaction #2 at 2026-12-20T18:00:00\.000Z \(ISO-8601 UTC\): 12 messages summarized, 1 turn \/ 3 messages retained; some retained tool outputs have been pruned/,
  );
  assert.match(prompt, /re-check git or workspace files/);
  assert.ok(!prompt.includes("Current todo list"), "mutable todos must stay out of the opening system prompt");
  assert.ok(!prompt.includes("Background shell jobs"), "mutable jobs must stay out of the opening system prompt");

  const liveState = formatPostCompactionLiveState("## Open work\n- Finish merge", {
    todos: [
      { content: "Resolve conflicts", status: "in_progress", priority: "high" },
      { content: "Run test suite", status: "pending", priority: "medium" },
    ],
    jobs: manyJobs,
  });
  assert.match(
    liveState,
    /^Current session state \(overrides any earlier session state in this conversation\):/,
  );
  assert.match(liveState, /Current todo list:/);
  assert.match(liveState, /- \[in_progress\] \(high\) Resolve conflicts/);
  assert.match(liveState, /- \[pending\] \(medium\) Run test suite/);
  assert.match(
    liveState,
    /Background shell jobs \(showing 20 of 26, 6 older finished omitted\):/,
  );
  assert.match(liveState, /- job_running \[running\]: /);
  assert.match(liveState, /chars omitted/);
  assert.match(liveState, /- job_started_first_finished_last \[completed, exit 0\]: echo long job/);
  assert.ok(!liveState.includes("job_done_1 "), "oldest finished jobs beyond cap should be dropped");
  assert.match(liveState, /- job_done_24 \[failed, exit 2\]: echo step 24/);
  const jobLines = liveState.split("\n").filter((line) => line.startsWith("- job_"));
  assert.equal(jobLines.length, 20);

  const overCapRunning = Array.from({ length: 23 }, (_, index) => ({
    id: `job_run_${index + 1}`,
    command: `sleep ${index + 1}`,
    status: "running",
    exitCode: null,
  }));
  const overCapState = formatPostCompactionLiveState("summary", {
    jobs: [
      ...overCapRunning,
      { id: "job_old_done", command: "echo done", status: "completed", exitCode: 0, finishedAt: "2026-12-20T18:00:00.000Z" },
    ],
  });
  assert.match(
    overCapState,
    /Background shell jobs \(showing 20 of 24, 3 running and 1 older finished omitted\):/,
  );
  assert.equal(overCapState.split("\n").filter((line) => line.startsWith("- job_")).length, 20);

  const emptyState = formatPostCompactionLiveState("## Open work\n- Old plan", {
    todos: [],
    jobs: [],
    skills: [],
  });
  assert.match(emptyState, /Current todo list:\n\(none\)/);
  assert.match(emptyState, /Background shell jobs:\n\(none\)/);
  assert.ok(!emptyState.includes("Active loaded skills"));

  const skillState = formatPostCompactionLiveState("summary", {
    instructionPaths: ["AGENTS.md", "packages/app/AGENTS.md"],
    skills: [
      { id: "normal-skill", path: "/repo/.pocket-harness/skills/normal-skill/SKILL.md", body: "Always verify builds." },
      {
        id: "huge-skill",
        description: "Checks required before deploying",
        path: "/repo/.pocket-harness/skills/huge-skill/SKILL.md",
        body: "h".repeat(25_000),
      },
      { id: "deleted-skill" },
    ],
  });
  assert.match(
    skillState,
    /Repository instructions reminder: continue following the AGENTS\.md instructions from the opening system prompt \(AGENTS\.md, packages\/app\/AGENTS\.md\)\./,
  );
  assert.match(
    skillState,
    /Active loaded skills \(re-read before your next step — do not rely on memory\):/,
  );
  assert.match(skillState, /### Skill normal-skill \(\/repo\/\.pocket-harness\/skills\/normal-skill\/SKILL\.md\)\nAlways verify builds\./);
  assert.match(
    skillState,
    /- huge-skill — Checks required before deploying \(\/repo\/\.pocket-harness\/skills\/huge-skill\/SKILL\.md\): Full text was cut for space\. Call the skill tool with id "huge-skill" and path "\/repo\/\.pocket-harness\/skills\/huge-skill\/SKILL\.md" before your next step if you are still on the same task or working on the same files\/topic\./,
  );
  assert.match(skillState, /- deleted-skill: \(skill no longer available on disk; reload if restored\)/);
  assert.ok(!emptyState.includes("Repository instructions reminder"));
});

test("post-compaction skills scale 8% total / 4% per skill with no cap and prioritize last to first", async () => {
  assert.deepEqual(resolveSummarySkillBudgets(32_000), {
    perSkillChars: 5_120,
    totalChars: 10_240,
  });
  assert.deepEqual(resolveSummarySkillBudgets(undefined), {
    perSkillChars: 20_480,
    totalChars: 40_960,
  });
  assert.deepEqual(resolveSummarySkillBudgets(1_000_000), {
    perSkillChars: 160_000,
    totalChars: 320_000,
  });
  assert.deepEqual(resolveSummarySkillBudgets(2_000_000), {
    perSkillChars: 320_000,
    totalChars: 640_000,
  });

  // On a 1M window (320k total, 160k per skill), three 140k-char skills exceed total (420k > 320k),
  // so the last two (newest) are kept in last-to-first order and the first (oldest) is omitted.
  const oneMillionState = formatPostCompactionLiveState("summary", {
    contextWindow: 1_000_000,
    skills: [
      { id: "oldest-skill", path: "/skills/oldest/SKILL.md", body: "a".repeat(140_000) },
      { id: "middle-skill", path: "/skills/middle/SKILL.md", body: "b".repeat(140_000) },
      { id: "newest-skill", path: "/skills/newest/SKILL.md", body: "c".repeat(140_000) },
    ],
  });
  assert.match(oneMillionState, /### Skill newest-skill \(\/skills\/newest\/SKILL\.md\)\nc{140000}/);
  assert.match(oneMillionState, /### Skill middle-skill \(\/skills\/middle\/SKILL\.md\)\nb{140000}/);
  assert.match(
    oneMillionState,
    /- oldest-skill \(\/skills\/oldest\/SKILL\.md\): Full text was cut for space\. Call the skill tool with id "oldest-skill" and path "\/skills\/oldest\/SKILL\.md" before your next step if you are still on the same task or working on the same files\/topic\./,
  );
  assert.ok(
    oneMillionState.indexOf("newest-skill") < oneMillionState.indexOf("middle-skill") &&
      oneMillionState.indexOf("middle-skill") < oneMillionState.indexOf("oldest-skill"),
  );

  // No upper cap: a 250k-char skill fits on a 2M window (320k per-skill budget) but not on a 1M window.
  const twoMillionState = formatPostCompactionLiveState("summary", {
    contextWindow: 2_000_000,
    skills: [{ id: "giant-skill", path: "/skills/giant/SKILL.md", body: "g".repeat(250_000) }],
  });
  assert.match(twoMillionState, /### Skill giant-skill \(\/skills\/giant\/SKILL\.md\)\ng{250000}/);

  // Custom percent and token overrides.
  assert.deepEqual(resolveSummarySkillBudgets(1_000_000, "12%", "6%"), {
    perSkillChars: 240_000,
    totalChars: 480_000,
  });
  assert.deepEqual(resolveSummarySkillBudgets(1_000_000, 10_000, 3_000), {
    perSkillChars: 12_000,
    totalChars: 40_000,
  });
  const customOverrideState = formatPostCompactionLiveState("summary", {
    contextWindow: 100_000,
    summarySkillsTotalTokens: "10%",
    summarySkillMaxTokens: "5%",
    skills: [{ id: "custom-skill", path: "/skills/custom/SKILL.md", body: "x".repeat(18_000) }],
  });
  assert.match(customOverrideState, /### Skill custom-skill \(\/skills\/custom\/SKILL\.md\)\nx{18000}/);

  // Omitted skill already reloaded in recent messages does not instruct another reload,
  // and long descriptions are truncated so they cannot bypass the skill budget.
  const longDescription = `Intro ${"D".repeat(5_000)} Outro`;
  const reloadedHugeState = formatPostCompactionLiveState("summary", {
    contextWindow: 100_000,
    skills: [
      {
        id: "huge-reloaded",
        description: longDescription,
        path: "/skills/huge-reloaded/SKILL.md",
        body: "h".repeat(30_000),
        inRecentMessages: true,
      },
    ],
  });
  assert.match(
    reloadedHugeState,
    /- huge-reloaded — Intro D+… \(\/skills\/huge-reloaded\/SKILL\.md\): Already loaded in the recent messages above\./,
  );
  assert.ok(!reloadedHugeState.includes("Call the skill tool"));
  assert.ok(reloadedHugeState.length < 1_000, "long description should be bounded");
});

test("edited oversized skills are not treated as already loaded in recent messages", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-skill-edit-"));
  try {
    const skillDir = path.join(root, ".pocket-harness", "skills", "big-skill");
    const skillPath = path.join(skillDir, "SKILL.md");
    fs.mkdirSync(skillDir, { recursive: true });
    const v1Body = `v1 ${"A".repeat(25_000)}`;
    fs.writeFileSync(skillPath, `---\nname: big-skill\ndescription: Big skill rules\n---\n${v1Body}\n`);

    const core = new HarnessCore({ contextWindow: 100_000 }, {});
    const session = {
      workspace: { roots: [root] },
      historySummary: "Earlier summary.",
      loadedSkills: [{ id: "big-skill", path: skillPath }],
      messages: [
        { role: "user", content: "continue" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_skill_1",
              type: "function",
              function: { name: "skill", arguments: JSON.stringify({ id: "big-skill" }) },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_skill_1",
          content: `Skill big-skill (${skillPath}):\n\n${v1Body}`,
        },
      ],
    };

    const unchangedCtx = core.summaryContext(session);
    assert.equal(unchangedCtx.skills[0].inRecentMessages, true);
    const unchangedBlock = formatPostCompactionLiveState(session.historySummary, unchangedCtx);
    assert.match(unchangedBlock, /Already loaded in the recent messages above\./);

    // Edit the oversized skill on disk: old tool output no longer matches, so reload is requested.
    const v2Body = `v2 ${"B".repeat(25_000)}`;
    fs.writeFileSync(skillPath, `---\nname: big-skill\ndescription: Big skill rules\n---\n${v2Body}\n`);
    const editedCtx = core.summaryContext(session);
    assert.equal(editedCtx.skills[0].inRecentMessages, undefined);
    const editedBlock = formatPostCompactionLiveState(session.historySummary, editedCtx);
    assert.match(editedBlock, /Call the skill tool with id "big-skill"/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tool pruning protects loaded skill outputs while pruning other older tool outputs", async () => {
  const core = new HarnessCore({}, {});
  const skillOutput = `Skill demo:\n\n${"S".repeat(8_000)}`;
  const otherOldOutput = "A".repeat(8_000);
  const newOutput = "B".repeat(12_000);
  const session = {
    systemPrompt: "sys",
    historySummary: undefined,
    archivedMessages: [],
    messages: [
      { role: "user", content: "current" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "skill_call",
            type: "function",
            function: { name: "skill", arguments: JSON.stringify({ id: "demo" }) },
          },
          {
            id: "other_call",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: "a" }) },
          },
          {
            id: "new_call",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: "b" }) },
          },
        ],
      },
      { role: "tool", tool_call_id: "skill_call", content: skillOutput },
      { role: "tool", tool_call_id: "other_call", content: otherOldOutput },
      { role: "tool", tool_call_id: "new_call", content: newOutput },
    ],
  };
  const changed = core.pruneOldToolOutputs(session, 3_000, [], {
    protectTokens: 2_500,
    minSavingsTokens: 200,
  });
  assert.equal(changed, true);
  assert.equal(session.messages[2].content, skillOutput, "skill output must be protected from pruning");
  assert.match(session.messages[3].content, /^\[Earlier tool output omitted/);
  assert.equal(session.messages[4].content, newOutput);
});

test("serializeTranscriptLevel labels tool-origin user messages as tool attachments and excludes them in user_only", async () => {
  const messages = [
    { role: "user", content: "Inspect the screenshot" },
    {
      role: "user",
      origin: "tool",
      content: [
        { type: "text", text: `Tool image result ${"i".repeat(3_000)}` },
        { type: "image", mimeType: "image/png", data: "AAAA" },
      ],
    },
  ];
  const full = serializeTranscriptLevel(messages, "full");
  assert.match(full, /User:\nInspect the screenshot/);
  assert.match(full, /Tool attachment:\nTool image result/);
  assert.ok(!full.includes("User:\nTool image result"));

  const clipped = serializeTranscriptLevel(messages, "outputs_clipped");
  assert.match(clipped, /Tool attachment:\nTool image result/);
  assert.match(clipped, /chars omitted/);

  const removed = serializeTranscriptLevel(messages, "outputs_removed");
  assert.match(removed, /Tool attachment: \[tool output omitted\]/);

  const userOnly = serializeTranscriptLevel(messages, "user_only");
  assert.match(userOnly, /User:\nInspect the screenshot/);
  assert.ok(!userOnly.includes("Tool attachment"));
  assert.ok(!userOnly.includes("Tool image result"));
});

test("recordTranscriptEvent keeps small diffs intact and compacts oversized and subagent diffs without mutating live events", () => {
  const transcript = [];

  // 1. Small diff stays verbatim.
  const smallEvent = {
    type: "tool_call_update",
    toolCallId: "c1",
    status: "completed",
    content: [{ type: "diff", path: "small.ts", oldText: "const a = 1;\n", newText: "const a = 2;\n" }],
  };
  recordTranscriptEvent(transcript, smallEvent);
  assert.equal(transcript[0].event.content[0].type, "diff");
  assert.equal(transcript[0].event.content[0].newText, "const a = 2;\n");

  // 2. Oversized single-file diff (> 64KB) is compacted in transcript while live event keeps full diff.
  const prefix = "line\n".repeat(10_000); // 50,000 chars
  const bigOld = `${prefix}old_value\n${prefix}`;
  const bigNew = `${prefix}new_value\n${prefix}`;
  const bigEvent = {
    type: "tool_call_update",
    toolCallId: "c2",
    status: "completed",
    content: [{ type: "diff", path: "huge.ts", oldText: bigOld, newText: bigNew }],
  };
  recordTranscriptEvent(transcript, bigEvent);
  assert.equal(bigEvent.content[0].type, "diff", "live event must remain untouched");
  assert.equal(bigEvent.content[0].newText.length, bigNew.length);
  const savedBig = transcript[1].event.content[0];
  assert.equal(savedBig.type, "content");
  assert.match(savedBig.content.text, /Saved diff preview: huge\.ts.*first change at line 10001/);
  assert.match(savedBig.content.text, /old_value/);
  assert.match(savedBig.content.text, /new_value/);
  assert.ok(savedBig.content.text.length < 12_000);

  // 3. Batch edit exceeding 128KB total diff chars is compacted.
  const medium = "m".repeat(20_000);
  const batchEvent = {
    type: "tool_call_update",
    toolCallId: "c3",
    status: "completed",
    content: Array.from({ length: 5 }, (_, i) => ({
      type: "diff",
      path: `file_${i}.ts`,
      oldText: `${medium}old${i}`,
      newText: `${medium}new${i}`,
    })),
  };
  recordTranscriptEvent(transcript, batchEvent);
  assert.ok(batchEvent.content.every((b) => b.type === "diff"));
  assert.ok(transcript[2].event.content.some((b) => b.type === "content" && b.content.text.includes("Saved diff preview:")));
  assert.ok(transcript[2].event.content.some((b) => b.type === "diff"), "remaining diffs that fit under 128KB stay exact");
  assert.ok(Buffer.byteLength(JSON.stringify(transcript[2].event.content), "utf8") <= MAX_PERSISTED_EVENT_CONTENT_BYTES + 2048);

  // 4. Subagent-wrapped oversized diff is also compacted without mutating the live event.
  const subEvent = {
    type: "subagent_event",
    sessionId: "child_1",
    event: {
      type: "tool_call_update",
      toolCallId: "c4",
      status: "completed",
      content: [{ type: "diff", path: "sub.ts", oldText: bigOld, newText: bigNew }],
    },
  };
  recordTranscriptEvent(transcript, subEvent);
  assert.equal(subEvent.event.content[0].type, "diff", "live subagent event must remain untouched");
  assert.equal(transcript[3].event.event.content[0].type, "content");
  assert.match(transcript[3].event.event.content[0].content.text, /Saved diff preview: sub\.ts/);

  // 5. Mixed batch: large file + tiny file keeps the tiny file as an exact diff.
  const mixedEvent = {
    type: "tool_call_update",
    toolCallId: "c5",
    status: "completed",
    content: [
      { type: "diff", path: "big.ts", oldText: bigOld, newText: bigNew },
      { type: "diff", path: "tiny.ts", oldText: "a", newText: "b" },
    ],
  };
  recordTranscriptEvent(transcript, mixedEvent);
  assert.equal(transcript[4].event.content[0].type, "content");
  assert.equal(transcript[4].event.content[1].type, "diff");
  assert.equal(transcript[4].event.content[1].newText, "b");

  // 6. Identical-content rewrite does not claim a change at line 1.
  const identical = "same\n".repeat(20_000);
  recordTranscriptEvent(transcript, {
    type: "tool_call_update",
    toolCallId: "c6",
    status: "completed",
    content: [{ type: "diff", path: "same.ts", oldText: identical, newText: identical }],
  });
  assert.match(transcript[5].event.content[0].content.text, /identical content/);
  assert.doesNotMatch(transcript[5].event.content[0].content.text, /first change at line/);

  // 7. Huge 100-file CJK batch stays strictly under MAX_PERSISTED_EVENT_CONTENT_BYTES in serialized UTF-8 bytes.
  const cjk = "漢".repeat(15_000); // 45 KB UTF-8 each
  const cjkBatch = {
    type: "tool_call_update",
    toolCallId: "c7",
    status: "completed",
    content: Array.from({ length: 100 }, (_, i) => ({
      type: "diff",
      path: `cjk_${i}.ts`,
      oldText: `${cjk}旧${i}`,
      newText: `${cjk}新${i}`,
    })),
  };
  recordTranscriptEvent(transcript, cjkBatch);
  const serializedBytes = Buffer.byteLength(JSON.stringify(transcript[6].event.content), "utf8");
  assert.ok(serializedBytes <= MAX_PERSISTED_EVENT_CONTENT_BYTES + 2048, `expected bounded batch bytes, got ${serializedBytes}`);

  // 8. Large image attachment block is NEVER dropped or counted against the 128KB diff/text cap.
  const largeImageData = "A".repeat(300_000);
  recordTranscriptEvent(transcript, {
    type: "tool_call_update",
    toolCallId: "c8",
    status: "completed",
    content: [
      { type: "content", content: { type: "text", text: "Read image.png" } },
      { type: "content", content: { type: "image", mimeType: "image/png", data: largeImageData } },
    ],
  });
  assert.equal(transcript[7].event.content.length, 2);
  assert.equal(transcript[7].event.content[1].content.type, "image");
  assert.equal(transcript[7].event.content[1].content.data, largeImageData);

  // 9. JSON escape expansion (e.g. ANSI escape codes) is measured in serialized bytes.
  const ansiLog = "\u001b[31merr\n".repeat(4_000); // raw ~40KB, JSON-escaped ~64KB each -> 2 files > 128KB serialized
  recordTranscriptEvent(transcript, {
    type: "tool_call_update",
    toolCallId: "c9",
    status: "completed",
    content: [
      { type: "diff", path: "a.log", oldText: `${ansiLog}1`, newText: `${ansiLog}2` },
      { type: "diff", path: "b.log", oldText: `${ansiLog}1`, newText: `${ansiLog}2` },
    ],
  });
  const ansiBytes = Buffer.byteLength(JSON.stringify(transcript[8].event.content), "utf8");
  assert.ok(ansiBytes <= MAX_PERSISTED_EVENT_CONTENT_BYTES, `expected serialized ANSI batch <= 128KB, got ${ansiBytes}`);

  // 10. Historical oversized diff in an existing loaded transcript is compacted by compactTranscriptForStorage.
  const historical = [
    { id: "old_1", role: "event", text: "", event: structuredClone(bigEvent) },
  ];
  const compactedHist = compactTranscriptForStorage(historical);
  assert.equal(compactedHist[0].event.content[0].type, "content");
  assert.match(compactedHist[0].event.content[0].content.text, /Saved diff preview: huge\.ts/);
});
