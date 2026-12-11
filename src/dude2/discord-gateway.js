/**
 * dude2 discord gateway — thin wrapper over discord.js for the dispatcher.
 *
 * separate from v1's client wiring so dude2 gets its own bot token
 * (op://AI/dude 2 discord token/password, injected via env by the nix
 * unit) and its own presence. the gateway only ingests messages into the
 * queue; sending replies is the run/api layer's job (phase 2).
 */

import { Client, GatewayIntentBits, Partials } from "discord.js";

/**
 * decide whether a discord message should be ingested into dude2's queue.
 * mirrors dude1's trigger rules (src/index.js): a direct tag of this bot,
 * a reply to a message authored by this bot, or any non-bot DM.
 * everything else is ignored — without this filter dude2 hijacks every
 * message in shared channels, including tags aimed at dude1.
 *
 * exported for unit testing; the real gateway calls it from messageCreate.
 */
export async function shouldIngest(clientUserId, message, { trackedThread = false } = {}) {
  if (!message || message.author?.bot) return false;
  if (trackedThread) return true;
  if (!message.guild) return true; // DMs always trigger
  // direct tag of this bot
  if (message.mentions?.has?.(clientUserId)) return true;
  // reply to one of our own messages (5s hard timeout, same as dude1 —
  // the REST fetchReference call can hang on rate limits)
  if (message.reference?.messageId) {
    const referenced = await Promise.race([
      message.fetchReference(),
      new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
    ]).catch(() => null);
    if (referenced?.author?.id === clientUserId) return true;
  }
  return false;
}

/**
 * create a logged-in client that calls onMessage({channelId, content,
 * messageId}) for every relevant message. returns { client, close() }.
 */
export async function createGateway(cfg, { onMessage, isTrackedThread = () => false } = {}) {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Message],
  });
  client.on("error", () => {}); // crash guard lives at process level

  const messages = [];
  client.on("messageCreate", async (message) => {
    try {
      const sourceChannelId = message.channel?.id ?? message.channelId;
      const trackedThread = Boolean(message.channel?.isThread?.() && (await isTrackedThread(sourceChannelId)));
      if (!(await shouldIngest(client.user.id, message, { trackedThread }))) return;
      const info = await messageToRunInfo(message);
      messages.push(info);
      await onMessage?.(info);
    } catch {
      // one malformed message must not kill the gateway
    }
  });

  await client.login(cfg.discordToken);
  return {
    client,
    /** recorded messages (e2e/stub use) */
    messages,
    /**
     * create a self-contained thread under a channel, seeded with an initial
     * message (the starter message is what the thread hangs off). used by
     * the dispatcher to give engineering runs one home instead of posting
     * into the general channel.
     */
    createThread: async ({ parentChannelId, name, initialMessage }) => {
      const parent = await client.channels.fetch(parentChannelId);
      if (!parent?.send) throw new Error(`cannot create thread: channel ${parentChannelId} is not sendable`);
      const starter = await parent.send(initialMessage || name || "engineering run");
      const thread = await starter.startThread({
        name: String(name || threadName(initialMessage)).slice(0, 100),
        reason: "self-contained engineering run thread",
      });
      return { channelId: thread.id, parentChannelId, messageId: starter.id };
    },
    /** send a reply into a channel/thread on behalf of a run */
    sendReply: async ({ channelId, text }) => {
      const channel = await client.channels.fetch(channelId);
      await channel.send(text);
    },
    /** discord expires typing after ~10s; refresh until this run exits. */
    startTyping: (channelId) => {
      let stopped = false;
      let channelPromise;
      const type = async () => {
        if (stopped) return;
        try {
          channelPromise ??= client.channels.fetch(channelId);
          const channel = await channelPromise;
          if (!stopped) await channel.sendTyping();
        } catch {
          channelPromise = null;
        }
      };
      void type();
      const timer = setInterval(type, 8000);
      timer.unref?.();
      return () => { stopped = true; clearInterval(timer); };
    },
    close: () => client.destroy(),
  };
}

export async function messageToRunInfo(message) {
  const sourceChannelId = message.channel?.id ?? message.channelId;
  let channelId = sourceChannelId;
  let threadId = message.channel?.isThread?.() ? sourceChannelId : null;
  if (!threadId && message.guild && message.startThread) {
    try {
      const thread = await message.startThread({ name: threadName(message.content), reason: "isolated dude agent session" });
      channelId = thread.id;
      threadId = thread.id;
    } catch {
      // missing thread permission must not drop the prompt; fall back to the channel
    }
  }
  const author = message.author?.tag || message.author?.username || message.author?.id || null;
  return { channelId, parentChannelId: sourceChannelId, threadId, content: message.content, messageId: message.id, author };
}

export function threadName(content = "agent session") {
  const clean = String(content).replace(/<@!?\d+>/g, "").replace(/\s+/g, " ").trim();
  return `dude: ${(clean || "agent session").slice(0, 85)}`;
}
