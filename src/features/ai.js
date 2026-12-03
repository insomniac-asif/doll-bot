// Doll's AI brain — dual-provider chat with tool-calling integration.
// Pure conversation → Mistral (fast, personality-tuned)
// Management/action requests → DeepSeek with function-calling tools
// Fallback chain: Mistral → DeepSeek chat → error message

import { getConfig } from '../config.js';
import { getSystemPrompt } from './personality.js';
import { isActiveConversation, dollSpokeRecently, markActionContext, isActionContext } from './conversationTracker.js';
import { getServerContext } from './serverAwareness.js';
import { getMemory, getGuildMemory } from './memory.js';
import { isManagementRequest, responseIndicatesAction, executeToolPath, stripDSML } from './toolRouter.js';
import { getFaqContext } from './faq.js';
import { isEnabled } from './featureToggle.js';
import { chatText, formatToolResult, guardNoCallReply, setToolReplyGuard } from './aiProvider.js';
import { getVaultContext } from './vault.js';
import { getImageContext } from './ocr.js';

const conversationHistory = new Map();
const MAX_HISTORY = 20;
const UNCONFIRMED_ACTION = "i couldn't confirm whether that action completed. please check the server before retrying.";
const MODERATION_RESULTS = 'banned|unbanned|kicked|muted|unmuted|timed out|warned|booted|ejected|expelled|removed';

function isInformationalRequest(text) {
  return /^(?:(?:what|why|when|where|who|which|is|are|does|did)\b|how\s+(?:do|does|can|could|would|should)\b|(?:(?:can|could|would)\s+you\s+)?(?:(?:explain|describe|define)\b|tell\s+me\s+(?:about|how|what)\b))/i.test(text);
}

// A directive addressed to a cached member needs a receipt even when its verb
// (or the model's eventual completion wording) is unknown to the tool router.
function isTargetedRequest(text, guild) {
  return text.split(/[.!?;]|\s+(?:and|then|also)\s+/i).some(clause => {
    const directive = clause.trim().replace(/^(?:please\s+|(?:can|could|would|will)\s+you\s+(?:please\s+)?)/i, '');
    if (isInformationalRequest(directive) || /^(?:hi|hey|hello|thanks?|greetings|and|or|also|then)\b/i.test(directive)) return false;
    return [...guild.members.cache.values()].some(member =>
      [member.displayName, member.user?.username].some(name => {
        if (!name) return false;
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`^(?:[a-z]+|get\\s+rid\\s+of)\\s+@?${escaped}(?=$|\\W)`, 'i').test(directive);
      }));
  });
}

// Receipt enforcement concerns this server's actions, not factual uses of words
// such as "made" or "was ejected" in an unrelated answer.
function isServerActionClaim(reply, guild) {
  // Generic member predicates and sentence-initial descriptions explain a
  // moderation state. Remove only that predicate, so an appended action claim
  // still needs a receipt; never exempt the whole answer or user question.
  reply = reply
    .replace(new RegExp(`\\b(?:(?:a|an|any|each|every) (?:member|user) (?:(?:who|that) )?is|(?:members|users) (?:(?:who|that) )?are) (?:${MODERATION_RESULTS})\\b`, 'gi'), '')
    .replace(new RegExp(`(^|[.!?]\\s+)(?:${MODERATION_RESULTS}) (?:members|users)(?=\\s+(?:cannot|can|may|must)\\b)`, 'gi'), '$1')
    .replace(new RegExp(`(^|[.!?]\\s+)being (?:${MODERATION_RESULTS})\\b`, 'gi'), '$1')
    .replace(/\b(?:a|an|any) (?:discord )?(?:server|guild|channel|category|role|embed|panel|invite|message) (?:is|can be) (?:\w+ed|made|set up)(?=\s+(?:by\s+\w+ing|when|if)\b)/gi, '');
  const serverTarget = /\b(server|guild|channel|category|role|embed|panel|invite|message|permissions?|member)\b/i.test(reply);
  const moderation = new RegExp(`\\b(?:${MODERATION_RESULTS})\\b|\\bno\\s+longer\\s+(?:(?:has|have)\\s+access|(?:in|part of|a member of)\\s+(?:the|this|our)\\s+(?:guild|server))\\b`, 'i').test(reply);
  if (responseIndicatesAction(reply) && serverTarget) return true;
  if (!moderation) return false;
  if (new RegExp(`\\b(?:i|we)(?:['’]ve|\\s+have)?\\s+(?:just\\s+)?(?:${MODERATION_RESULTS})\\b`, 'i').test(reply)) return true;
  if (new RegExp(`\\b(?:they|he|she|it|you)(?:['’](?:ve|s|re)|\\s+(?:have|has|had|are|were|was|is))(?:\\s+(?:just|already))?\\s+(?:been\\s+)?(?:${MODERATION_RESULTS})\\b`, 'i').test(reply)) return true;
  if (serverTarget) return true;
  return [...guild.members.cache.values()].some(member =>
    [member.displayName, member.user?.username].some(name => {
      if (!name) return false;
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|\\W)${escaped}(?=$|\\W)`, 'i').test(reply);
    }));
}

function impliesAction(reply, guild) {
  if (!responseIndicatesAction(reply)) return false;
  return isServerActionClaim(reply, guild)
    || /\b(?:on it|let me (?:check|look|handle|do|take care)|i(?:['’]ll| will) (?:handle|do|take care)|give me a (?:sec|moment|minute))\b/i.test(reply)
    || /^(?:all set|done|sorted|good to go|taken care of|handled)[.!]?$/i.test(reply.trim());
}

function getHistory(channelId) {
  if (!conversationHistory.has(channelId)) conversationHistory.set(channelId, []);
  return conversationHistory.get(channelId);
}

function trimHistory(channelId) {
  const history = getHistory(channelId);
  if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
}

// ── Providers ────────────────────────────────────────────────────────────

// Chat completion with Mistral-first / DeepSeek-fallback (see aiProvider.js).
async function callChat(messages) {
  return chatText(messages, { maxTokens: 600, temperature: 0.8 });
}

// ── ID Resolution ────────────────────────────────────────────────────────
// Replace raw Discord snowflake IDs in Doll's output with human-readable names.
export function resolveIds(text, guild) {
  if (!guild || !text) return text;
  // <@userId> or <@!userId> → display name
  text = text.replace(/<@!?(\d{17,20})>/g, (match, id) => {
    const member = guild.members.cache.get(id);
    if (member) return `@${member.displayName}`;
    return match;
  });
  // <#channelId> → #channel-name
  text = text.replace(/<#(\d{17,20})>/g, (match, id) => {
    const ch = guild.channels.cache.get(id);
    if (ch) return `#${ch.name}`;
    return match;
  });
  // <@&roleId> → @role-name
  text = text.replace(/<@&(\d{17,20})>/g, (match, id) => {
    const role = guild.roles.cache.get(id);
    if (role) return `@${role.name}`;
    return match;
  });
  return text;
}

// ── System Prompt Builder ────────────────────────────────────────────────

function buildSystemPrompt(message) {
  const config = getConfig(message.guild.id);
  const basePrompt = getSystemPrompt(config, message.guild);

  // Server context (channels, roles, members map)
  const serverCtx = getServerContext(message.guild);

  // User memory
  const userMem = getMemory(message.guild.id, message.author.id);
  const userMemBlock = userMem.notes.length
    ? `\n\nwhat you remember about ${message.member?.displayName || message.author.username}:\n${userMem.notes.join('\n')}`
    : '';

  // Server memory
  const guildMem = getGuildMemory(message.guild.id);
  const guildMemBlock = guildMem.length
    ? `\n\nserver notes you've memorized:\n${guildMem.join('\n')}`
    : '';

  // Relevant FAQ entries (so Doll answers known questions correctly when engaged)
  const faqBlock = isEnabled(message.guild.id, 'autoFaq')
    ? getFaqContext(message.guild.id, message.content)
    : '';

  // Long-term conversation vault (Crodie-ported awareness, opt-in)
  const vaultBlock = getVaultContext(message.guild.id, message.content);

  return basePrompt + serverCtx + userMemBlock + guildMemBlock + faqBlock + vaultBlock +
    '\n\nimportant: never show raw Discord IDs to users. always use #channel-name, @username, @role-name.';
}

// ── Chat ─────────────────────────────────────────────────────────────────

export async function chat(message) {
  const systemPrompt = buildSystemPrompt(message);
  const history = getHistory(message.channel.id);

  // Clean the incoming message. CRITICAL: resolve channel/role/user mentions to
  // their real NAMES before the model sees them — otherwise the model gets a raw
  // <#id> snowflake it can't identify and GUESSES the wrong channel (e.g. "alerts"
  // → "✿-colors"). Strip only Doll's own @mention, keep everything else as names.
  const botMention = new RegExp(`<@!?${message.client.user.id}>`, 'g');
  const cleaned = resolveIds(message.content.replace(botMention, '').trim(), message.guild);
  const speaker = message.member?.displayName || message.author.username;
  const userTurn = { role: 'user', content: `${speaker}: ${cleaned}` };
  const requestText = cleaned.replace(/^doll\b[\s,:-]*/i, '');
  const managementRequest = isManagementRequest(requestText);
  const actionRequest = (managementRequest && !isInformationalRequest(requestText))
    || isTargetedRequest(requestText, message.guild);
  // Only completed exchanges belong in shared history. An unresolved request
  // must stay private to its invocation so a concurrent turn cannot execute it.
  const turnHistory = [...history, userTurn];
  const rememberReply = reply => {
    history.push(userTurn, { role: 'assistant', content: reply });
    trimHistory(message.channel.id);
    return reply;
  };

  // Ambient context (recent channel messages for room-reading) — also resolved
  let ambient = '';
  try {
    const recent = await message.channel.messages.fetch({ limit: 5, before: message.id });
    const lines = recent.reverse().map(m => {
      if (m.author.bot && m.author.id !== message.client.user.id) return null;
      const name = m.member?.displayName || m.author.username;
      const content = m.content ? resolveIds(m.content.substring(0, 200), message.guild) : '[embed/attachment]';
      return `${name}: ${content}`;
    }).filter(Boolean);
    if (lines.length) ambient = `\n\nrecent channel context (for awareness, don't repeat):\n${lines.join('\n')}`;
  } catch { /* no perms or empty */ }

  // OCR: if the message has an image and OCR is on, let Doll "see" its text
  const imageCtx = await getImageContext(message).catch(() => '');

  const fullSystemPrompt = systemPrompt + ambient + imageCtx;
  const channelId = message.channel.id;
  const userId = message.author.id;

  // ── Route: management request OR an active action flow → tools ──
  // The action-context check keeps multi-step setups (e.g. "make roles" →
  // "name the channel roles" → "now the embed") on the tool path so Doll
  // actually does each step instead of the chat model claiming she did.
  if (managementRequest || actionRequest || isActionContext(channelId, userId)) {
    const replyGuard = setToolReplyGuard(userTurn, actionRequest ? false :
      reply => !impliesAction(reply, message.guild) && !isServerActionClaim(reply, message.guild));
    try {
      let reply = await executeToolPath(message, fullSystemPrompt, turnHistory);
      reply = resolveIds(reply, message.guild);
      if (!replyGuard.noCall) reply = formatToolResult(reply);
      if (actionRequest || !replyGuard.noCall) markActionContext(channelId, userId);
      return rememberReply(reply);
    } catch (e) {
      console.error('[AI] Tool path failed:', e.message);
      return rememberReply(UNCONFIRMED_ACTION);
    }
  }

  // ── Route: pure chat → Mistral ──
  // Hard guard: on the chat path Doll has NO tools, so she must never claim to
  // have performed (or to be performing) a server action — that's how false
  // "channel created!" replies happen. If the user wants something done, she
  // says she's on it, which re-routes her to the real tools.
  const chatGuard = `\n\nYOU ARE IN CONVERSATION MODE — you cannot create, delete, edit, assign, post, or change anything from here. If the user asks you to DO something (make/create a channel, role, embed, panel; assign/remove a role; ban/kick/mute; post/announce; set anything up), do NOT claim it's done, ready, created, or going in. Instead say you're on it (e.g. "on it — setting that up now") and nothing else about having done it. Only describe an action as completed if a tool result in this conversation actually confirms it.`;
  const messages = [
    { role: 'system', content: fullSystemPrompt + chatGuard },
    ...turnHistory,
  ];

  let reply = await callChat(messages);
  reply = stripDSML(reply);
  if (!reply) return rememberReply('i\'m having trouble connecting to my brain right now. try again in a sec.');

  // If the reply implies an action ("on it" / "i'll handle that" / completion
  // claims), re-route to the tools so she ACTUALLY does it instead of just saying so.
  if (impliesAction(reply, message.guild)) {
    try {
      console.log('[AI] Re-routing to tool path — chat reply implied an action');
      let toolReply = await executeToolPath(message, fullSystemPrompt, turnHistory);
      toolReply = formatToolResult(resolveIds(toolReply, message.guild));
      markActionContext(channelId, userId);
      return rememberReply(toolReply);
    } catch (e) {
      console.error('[AI] Re-route tool path failed:', e.message);
      reply = UNCONFIRMED_ACTION;
    }
  } else if (isServerActionClaim(reply, message.guild)) {
    reply = guardNoCallReply(reply);
  }

  reply = resolveIds(reply, message.guild);
  return rememberReply(reply);
}

// ── Response gating ──────────────────────────────────────────────────────

export async function shouldRespond(message, client) {
  if (message.author.bot || !message.guild) return false;

  // Direct triggers
  if (message.mentions.has(client.user)) return true;
  if (/\bdoll\b/i.test(message.content)) return true;

  const config = getConfig(message.guild.id);
  if (config.aiChannels.length > 0 && config.aiChannels.includes(message.channel.id)) return true;

  // Reply to Doll's message
  if (message.reference?.messageId) {
    try {
      const ref = await message.channel.messages.fetch(message.reference.messageId);
      if (ref?.author?.id === client.user.id) return true;
    } catch { /* referenced message gone */ }
  }

  // Active conversation window
  if (isActiveConversation(message.channel.id, message.author.id)) return true;

  // Doll just spoke in this channel
  if (dollSpokeRecently(message.channel.id, 45_000)) return true;

  return false;
}
