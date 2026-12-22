// Sends the morning report to a Discord channel through an incoming webhook.
import { withRetry } from "./retry.js";

const MESSAGE_LIMIT = 2000;
const WEBHOOK = /^https:\/\/(?:[a-z]+\.)?discord(?:app)?\.com\/api\/webhooks\//;

// Cuts at a line break, so a long report arrives as several readable messages.
export function splitMessage(text, limit = MESSAGE_LIMIT) {
  const parts = [""];
  for (const line of text.split("\n")) {
    const current = parts.at(-1);
    const joined = current ? `${current}\n${line}` : line;
    if (joined.length <= limit) parts[parts.length - 1] = joined;
    else parts.push(line.slice(0, limit));
  }
  return parts.filter(Boolean);
}

export async function sendDiscord(config, text, { fetchImpl = fetch, onRetry } = {}) {
  if (!config.discordWebhook) return { sent: false, reason: "DISCORD_WEBHOOK_URL is not set" };
  if (!WEBHOOK.test(config.discordWebhook)) return { sent: false, reason: "DISCORD_WEBHOOK_URL is not a Discord webhook" };

  for (const content of splitMessage(text)) {
    const post = async () => {
      const response = await fetchImpl(config.discordWebhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // No report line may ping anyone.
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Discord answered ${response.status}`);
    };
    await withRetry(config, post, { onRetry });
  }
  return { sent: true };
}
