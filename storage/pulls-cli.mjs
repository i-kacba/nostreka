#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// `nostreka-ai pulls`: hands a pull request over from a terminal or a tool. The home takes it exactly as from the MCP tool
// `hand_over_pull_request`, so a pull request has one owner whichever of them comes first.
import { parseArgs } from "node:util";
import { apiJson, turnBridge } from "./files-cli.mjs";

const HELP = `\
Usage: nostreka-ai pulls hand-over <link> --head <commit> (--task <project#ref> | --title <text>) [--base <commit>]
       nostreka-ai pulls hand-over <link> --head <commit> --task <project#ref> --merges <tool>
       nostreka-ai pulls status <link>

hand-over does the same as the tool hand_over_pull_request.
--merges is for a tool of yours that merges by itself. It becomes the owner of the pull request.
status tells who takes the pull request further, on which tasks, and the verdict of its review.`;

const failure = (status, message) => Object.assign(new Error(message), { status });

export async function runPullsCli(argv, env = process.env) {
  let parsed;
  try {
    const text = { type: "string" };
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      head: text, base: text, task: text, title: text, merges: text, help: { type: "boolean", short: "h" } } });
  } catch (error) {
    throw failure(400, error.message);
  }
  const { values: { help, ...values }, positionals: [command, pull, ...extra] } = parsed;
  if (help || !command) {
    console.log(HELP);
    return;
  }
  if (!["hand-over", "status"].includes(command) || !pull || extra.length) throw failure(400, HELP);
  const endpoint = turnBridge(env);
  if (!endpoint) throw failure(401, "This is available only in the owner's own conversations and their subagents.");
  const action = command === "hand-over" && values.merges !== undefined ? "claim" : command;
  console.log(JSON.stringify(await apiJson(endpoint, "POST", "/pulls/" + action, { pull, ...values }, env), null, 2));
}

if (import.meta.main) {
  runPullsCli(process.argv.slice(2)).catch(error => {
    console.error(error?.status ? error.message : "Nostreka bridge is unavailable. Ensure Nostreka AI is running and paired.");
    process.exit(error?.status === 409 ? 2 : 1);
  });
}
