/**
 * dude2 discord gateway — thin wrapper over discord.js for the dispatcher.
 *
 * separate from v1's client wiring so dude2 gets its own bot token
 * (op://AI/dude 2 discord token/password, injected via env by the nix
 * unit) and its own presence. the gateway only ingests messages into the
 * queue; sending replies is the run/api layer's job (phase 2).
 */

import { Client, GatewayIntentBits, Partials } from "discord.js";

const THREAD_HISTORY_LIMIT = 50;
// gambling interactions are handled by a loopback service; forwarding avoids a
// second gateway login for the same bot token. guild slash commands are
// registered here too so /status, /closeout etc. appear in discord's picker.
const GAMBLE_INTERACTION_URL = process.env.DUDE2_GAMBLE_INTERACTION_URL || "http://127.0.0.1:4789/interactions";
const GAMBLE_COMMAND_NAMES = ["quote", "models", "status", "closeout", "reflect", "help"];
const GAMBLE_COMMANDS = [
  { name: "quote", description: "Quote the active ETH 15m window", options: [
    { type: 3, name: "model", description: "Model id (optional)", required: false },
  ] },
  { name: "models", description: "List the gambling models" },
  { name: "status", description: "Current period trades, net, bankroll" },
  { name: "closeout", description: "End this period, print its summary, run the reviewer" },
  { name: "reflect", description: "Run the calibration + tuning reflection" },
  { name: "help", description: "List gambling commands" },
];

/**
 * register guild slash commands. guild commands show up immediately, unlike
 * global commands which discord can cache for up to an hour. the bot only owns
 * the gambling commands, so replacing the guild's command set is intentional.
 */
export async function registerGambleCommands(client) {
  if (!client?.guilds?.cache) return 0;
  let registered = 0;
  for (const guild of client.guilds.cache.values()) {
    try {
      await guild.commands.set(GAMBLE_COMMANDS);
      registered += 1;
    } catch (err) {
      console.error(`[gateway] slash command registration failed for ${guild.id}: ${err.message}`);
    }
  }
  return registered;
}
const THREAD_CONTENT_MAX_CHARS = 12_000;
const THREAD_FETCH_TIMEOUT_MS = 5_000;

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
      /** @type {Promise<null>} */ (new Promise(/**
       */
      (resolve) => setTimeout(() => resolve(null), 5000))),
    ]).catch(() => null);
    if (referenced?.author?.id === clientUserId) return true;
  }
  return false;
}

/**
 * create a logged-in client that calls onMessage({channelId, content,
 * messageId}) for every relevant message. returns { client, close() }.
 * @param {ReturnType<typeof import("./config.js").loadConfig>} cfg
 * @param {{
 *   onMessage?: (info) => unknown,
 *   isTrackedThread?: (channelId: string) => boolean,
 * }} [opts]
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

  /** @type {{channelId: string, content: string, messageId: string}[]} */
  const messages = [];
  client.on("interactionCreate", /**
   */
  async (interaction) => {
    try {
      let payload = null;
      if (interaction.isButton()) {
        const customId = interaction.customId ?? "";
        if (!customId.startsWith("gamble:")) return;
        payload = {
          customId,
          userId: interaction.user?.id,
          messageId: interaction.message?.id,
          channelId: interaction.channelId,
          interactionId: interaction.id,
          token: interaction.token,
        };
      } else if (interaction.isChatInputCommand()) {
        if (!GAMBLE_COMMAND_NAMES.includes(interaction.commandName)) return;
        const args = (interaction.options?.data || [])
          .map((o) => String(o.value ?? ""))
          .filter(Boolean)
          .join(" ");
        payload = {
          commandName: interaction.commandName,
          args,
          userId: interaction.user?.id,
          channelId: interaction.channelId,
          guildId: interaction.guildId,
          interactionId: interaction.id,
          token: interaction.token,
        };
      } else {
        return;
      }
      const res = await fetch(GAMBLE_INTERACTION_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`http ${res.status}`);
    } catch (err) {
      console.error(`[gateway] gambling interaction forward failed: ${err.message}`);
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ content: "gambling service isn't running right now.", flags: 64 }).catch(() => {});
      }
    }
  });

  client.on("messageCreate", /**
   */
  async (message) => {
    try {
      const sourceChannelId = message.channel?.id ?? message.channelId;
      const trackedThread = Boolean(message.channel?.isThread?.() && (await isTrackedThread(sourceChannelId)));
      if (!(await shouldIngest(client.user?.id ?? "", message, { trackedThread }))) return;
      const info = await messageToRunInfo(message, {
        includeThreadContent: Boolean(message.channel?.isThread?.()),
      });
      messages.push(info);
      await onMessage?.(info);
    } catch {
      // one malformed message must not kill the gateway
    }
  });

  if (!cfg.discordToken) throw new Error("discord token not configured");
  await client.login(cfg.discordToken);
  await registerGambleCommands(client);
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
    createThread: /**
     */
    async ({ parentChannelId, name, initialMessage }) => {
      const parent = await client.channels.fetch(parentChannelId);
      if (!parent || !("send" in parent)) {
        throw new Error(`cannot create thread: channel ${parentChannelId} is not sendable`);
      }
      const starter = await parent.send(initialMessage || name || "engineering run");
      const thread = await starter.startThread({
        name: String(name || threadName(initialMessage)).slice(0, 100),
        reason: "self-contained engineering run thread",
      });
      return { channelId: thread.id, parentChannelId, messageId: starter.id };
    },
    /** send a reply into a channel/thread on behalf of a run */
    sendReply: /**
     */
    async ({ channelId, text }) => {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !("send" in channel)) throw new Error(`channel ${channelId} is not sendable`);
      await channel.send(text);
    },
    /** discord expires typing after ~10s; refresh until this run exits. */
    startTyping: /**
     */
    (channelId) => {
      let stopped = false;
      let channelPromise;
      const type = async () => {
        if (stopped) return;
        try {
          channelPromise ??= client.channels.fetch(channelId);
          const channel = await channelPromise;
          if (!channel || !("sendTyping" in channel)) return;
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

/**
 * escape a value so it cannot break out of the transcript's HTML-like tags.
 * history is model context, not rendered HTML, but keeping the tag structure
 * intact matters: a literal `</message>` in a chat message must not end the
 * message block early.
 * @param {unknown} value
 */
export function escapeDiscordContextText(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * @param {unknown} value
 */
function escapeDiscordContextAttribute(value) {
  return escapeDiscordContextText(value)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * fetch the messages that came before this one in a discord thread and render
 * them as a compact, tagged transcript. best-effort: a missing/failed fetch,
 * an empty thread, or a slow discord API must never drop the prompt.
 *
 * exported for unit testing. `before` keeps the message being ingested out of
 * the history; the prompt already carries its content separately.
 */
/**
 */
export async function fetchThreadContent(message, {
  /** @type {number} */ limit = THREAD_HISTORY_LIMIT,
  /** @type {number} */ maxChars = THREAD_CONTENT_MAX_CHARS,
  /** @type {number} */ timeoutMs = THREAD_FETCH_TIMEOUT_MS,
} = {}) {
  const channel = message?.channel;
  if (!channel?.isThread?.()) return null;
  if (typeof channel.messages?.fetch !== "function") return null;

  let timer;
  try {
    const collection = await Promise.race([
      channel.messages.fetch({ limit, before: message.id }),
      new Promise(/**
       */
      (resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]).catch(() => null);
    if (!collection) return null;

    const messages = [...collection.values()]
      .filter(/**
       */
      (m) => m && (m.content || m.attachments?.size || m.embeds?.length))
      .sort(/**
       */
      (a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0));
    const blocks = messages.map(/**
     */
    (m) => {
      const author = m.author?.tag || m.author?.username || m.author?.id || "unknown";
      const body = String(m.content ?? "").trim()
        || (m.attachments?.size ? "[attachment]" : "[embed]");
      return `<message author="${escapeDiscordContextAttribute(author)}">\n${escapeDiscordContextText(body)}\n</message>`;
    });
    if (!blocks.length) return null;

    const content = blocks.join("\n\n");
    return content.length > maxChars ? `<truncated>\n${content.slice(-maxChars)}` : content;
  } finally {
    clearTimeout(timer);
  }
}

/**
 */
export async function messageToRunInfo(message, {
  /** @type {boolean} */ includeThreadContent = false,
} = {}) {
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
  const threadContent = includeThreadContent ? await fetchThreadContent(message) : null;
  return {
    channelId,
    parentChannelId: sourceChannelId,
    threadId,
    content: message.content,
    messageId: message.id,
    author,
    ...(threadContent ? { threadContent } : {}),
  };
}

/**
 */
export function threadName(content = "agent session") {
  const clean = String(content).replace(/<@!?\d+>/g, "").replace(/\s+/g, " ").trim();
  return `dude: ${(clean || "agent session").slice(0, 85)}`;
}
