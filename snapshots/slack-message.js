#!/usr/bin/env node
/*
 * Prints the payload the monthly workflow posts to Slack, `{"text": …}`, from the environment its last job sets
 * (see .github/workflows/monthly-snapshot.yml). The message is built by src/slack-message.js.
 */
import { slackMessage } from "./src/slack-message.js";

const { env } = process;
const text = slackMessage({
  snapshotResult: env.SNAPSHOT_RESULT,
  generated: env.GENERATED === "success",
  period: env.PERIOD,
  runUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
  repoUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}`,
  urls: (env.IPFS_URLS ?? "").split(" ").filter(Boolean),
  report: env.REPORT ? JSON.parse(env.REPORT) : undefined,
  batches: { 1: env.ETHEREUM_BATCH_URL, 100: env.GNOSIS_BATCH_URL },
});
process.stdout.write(`${JSON.stringify({ text })}\n`);
