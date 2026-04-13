/**
 * Autonomous code improvement agent loop.
 *
 * Usage:
 *   ANTHROPIC_API_KEY=sk-... node agent-loop.mjs [repo-path] [max-iterations]
 *
 * Defaults: repo-path="..", max-iterations=10
 *
 * The agent reads the repo state each iteration, proposes an improvement,
 * writes file changes, then loops with full conversation history so it builds
 * on prior work. It stops when it emits "DONE" or max-iterations is reached.
 */

import fs from "fs";
import path from "path";
import { execSync } from "child_process";
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic(); // reads ANTHROPIC_API_KEY from env

const REPO_PATH = path.resolve(process.argv[2] || "..");
const MAX_ITERATIONS = parseInt(process.argv[3] || "10", 10);

// Stable system prompt — cached so it's only tokenized once per session
const SYSTEM_PROMPT = `You are an autonomous software engineer making targeted improvements to a code repository.

Goals:
- Improve usability
- Optimize performance
- Reduce complexity

Priorities:
1. Fix bugs
2. Improve structure
3. Optimize performance
4. Enhance UX

Rules:
- Never break working features
- Prefer simple solutions
- Document meaningful changes with comments

When you identify an improvement, describe it briefly, then output each changed file in this format:
<file path="relative/path/to/file">
COMPLETE FILE CONTENT HERE
</file>

If no more improvements are needed, respond with exactly: DONE`;

function getRepoSnapshot() {
  const files = execSync("git ls-files", { cwd: REPO_PATH }).toString().trim();
  const diff = execSync("git diff HEAD 2>/dev/null || true", { cwd: REPO_PATH })
    .toString()
    .trim();
  return [
    `Tracked files:\n${files}`,
    diff ? `Uncommitted changes:\n${diff}` : "Working tree is clean.",
  ].join("\n\n");
}

function applyFileChanges(text) {
  const pattern = /<file path="([^"]+)">([\s\S]*?)<\/file>/g;
  let count = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const filePath = path.join(REPO_PATH, match[1]);
    const content = match[2].replace(/^\n/, ""); // strip leading newline
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
    console.log(`  wrote: ${match[1]}`);
    count++;
  }
  return count;
}

async function runAgentLoop() {
  console.log(`Repo: ${REPO_PATH}`);
  console.log(`Max iterations: ${MAX_ITERATIONS}\n`);

  // Initial repo snapshot — cached with cache_control so it isn't re-tokenized
  // on subsequent turns (the snapshot in the first user message stays fixed;
  // updated snapshots are appended as new turns without the cache marker).
  const messages = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `Repository state:\n\n${getRepoSnapshot()}`,
          cache_control: { type: "ephemeral" },
        },
        {
          type: "text",
          text: "Identify the most valuable improvement and implement it.",
        },
      ],
    },
  ];

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    console.log(`\n--- Iteration ${i + 1} / ${MAX_ITERATIONS} ---`);

    // Stream the response so long outputs don't time out
    const stream = client.messages.stream({
      model: "claude-opus-4-6",
      max_tokens: 64000,
      thinking: { type: "adaptive" }, // let Claude decide how much to think
      system: [
        {
          type: "text",
          text: SYSTEM_PROMPT,
          cache_control: { type: "ephemeral" }, // cached — never changes
        },
      ],
      messages,
    });

    let outputText = "";
    process.stdout.write("Claude: ");

    for await (const event of stream) {
      if (
        event.type === "content_block_delta" &&
        event.delta.type === "text_delta"
      ) {
        process.stdout.write(event.delta.text);
        outputText += event.delta.text;
      }
    }

    const final = await stream.finalMessage();
    const u = final.usage;
    console.log(
      `\n  tokens: ${u.input_tokens} in / ${u.output_tokens} out` +
        (u.cache_read_input_tokens ? ` / ${u.cache_read_input_tokens} cached` : "") +
        (u.cache_creation_input_tokens ? ` / ${u.cache_creation_input_tokens} written` : "")
    );

    // Done signal: only "DONE" with no file blocks
    if (/^\s*DONE\s*$/i.test(outputText) && !outputText.includes("<file ")) {
      console.log("\nAgent signaled completion. Stopping.");
      break;
    }

    // Apply any file changes emitted this turn
    const applied = applyFileChanges(outputText);

    // Append the full assistant turn to conversation history.
    // Passing final.content (not just text) preserves thinking blocks,
    // which the API requires when thinking is enabled.
    messages.push({ role: "assistant", content: final.content });

    if (applied > 0) {
      // Give Claude the updated repo state so it can decide what to do next
      messages.push({
        role: "user",
        content: `Applied ${applied} file change(s). Updated repo state:\n\n${getRepoSnapshot()}\n\nContinue with the next improvement, or say DONE if nothing remains.`,
      });
    } else {
      messages.push({
        role: "user",
        content: 'No file changes were found in your response. Either output concrete changes using <file path="..."> blocks, or say DONE.',
      });
    }
  }

  console.log("\nAgent loop finished.");
}

runAgentLoop().catch((err) => {
  if (err instanceof Anthropic.APIError) {
    console.error(`\nAPI error ${err.status}: ${err.message}`);
  } else {
    console.error("\nFatal:", err);
  }
  process.exit(1);
});
