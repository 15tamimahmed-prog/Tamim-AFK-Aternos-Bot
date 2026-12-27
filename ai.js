"use strict";

// AI chat: replies to players and makes small talk like a person would.
// Works with any OpenAI-compatible API; defaults to Groq (has a free tier).

const { addLog } = require("./logger");

const API_KEY = process.env.AI_API_KEY;
const BASE_URL = process.env.AI_BASE_URL || "https://api.groq.com/openai/v1";
const MODEL = process.env.AI_MODEL || "openai/gpt-oss-20b";

const MIN_REPLY_GAP_MS = 4000; // avoids spam kicks and burning the API quota
const HISTORY_LIMIT = 20;
const SKIP = "SKIP";

// Kept outside the bot instance so it remembers the chat across reconnects
const history = [];
let busy = false;
let lastReplyAt = 0;

function isEnabled() {
  return Boolean(API_KEY);
}

function remember(role, content) {
  history.push({ role, content });
  while (history.length > HISTORY_LIMIT) history.shift();
}

function systemPrompt(botName) {
  return [
    `You are ${botName}, a player hanging out on a Minecraft server.`,
    "Chat like a real, relaxed player: short, casual, mostly lowercase, a bit of slang, no emoji, no formal sentences.",
    "Keep it under 100 characters. Vary what you say and never repeat yourself.",
    "Reply in the language the player uses.",
    "If someone sincerely asks whether you are a bot or an AI, say yes.",
    "Keep it friendly and suitable for kids.",
    `If a message is clearly meant for someone else and needs nothing from you, answer exactly ${SKIP}.`,
  ].join(" ");
}

// Model output goes straight into game chat, so it must never run a command
function clean(text) {
  return String(text || "")
    .replace(/[\u0000-\u001f\u007f§]+/g, " ")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .replace(/^[\s/!.]+/, "")
    .slice(0, 200);
}

async function ask(botName, extra) {
  const body = {
    model: MODEL,
    messages: [
      { role: "system", content: systemPrompt(botName) },
      ...history,
      ...(extra ? [{ role: "user", content: extra }] : []),
    ],
    max_completion_tokens: 500,
  };
  // gpt-oss "thinks" before answering; keep that short so replies are quick
  if (MODEL.includes("gpt-oss")) body.reasoning_effort = "low";

  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`AI request failed with status ${res.status}`);

  const data = await res.json();
  const text = clean(data.choices?.[0]?.message?.content);
  return text.toUpperCase().startsWith(SKIP) ? "" : text;
}

// Wait like someone typing before sending
function typingDelay(text) {
  return Math.min(1000 + text.length * 60, 6000);
}

async function send(bot, botName, extra) {
  if (busy) return;
  busy = true;
  try {
    const reply = await ask(botName, extra);
    if (!reply) return;
    await new Promise((resolve) => setTimeout(resolve, typingDelay(reply)));
    if (!bot.entity || bot._client?.ended) return; // disconnected meanwhile
    bot.chat(reply);
    remember("assistant", reply);
    lastReplyAt = Date.now();
  } catch (e) {
    addLog(`[AI] ${e.message}`);
  } finally {
    busy = false;
  }
}

function reply(bot, username, message) {
  remember("user", `${username}: ${message}`);
  if (Date.now() - lastReplyAt < MIN_REPLY_GAP_MS) return Promise.resolve();
  return send(bot, bot.username);
}

// Start a conversation, but only if there is someone to hear it
function smallTalk(bot) {
  const others = Object.keys(bot.players || {}).filter((n) => n !== bot.username);
  if (others.length === 0) return Promise.resolve();
  return send(
    bot,
    bot.username,
    `(Nobody asked you anything. Say one new, casual thing in chat. Players online: ${others.join(", ")}.)`,
  );
}

module.exports = { isEnabled, reply, smallTalk };
