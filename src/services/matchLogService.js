import { createEmbed } from '../utils/embeds.js';
import { logger } from '../utils/logger.js';
import { generateMatchCommentary, isCommentaryAvailable } from './matchCommentary.js';

const KEY_PREFIX = 'matchLog:';

const DEFAULT_STATE = {
  enabled: false,
  resultsChannelId: null,
  logChannelId: null,
  refRoleId: null,
  commentaryEnabled: true,
  nextId: 1,
  matches: [],
};

const MENTION = '<@!?(\\d+)>';
const PATTERNS = [
  // @Isagi vs @Bachira 3-2
  {
    regex: new RegExp(`${MENTION}\\s*(?:vs\\.?|v|x)\\s*${MENTION}\\s*(\\d+)\\s*[-:]\\s*(\\d+)`, 'i'),
    map: (m) => ({ p1: m[1], p2: m[2], s1: Number(m[3]), s2: Number(m[4]) }),
  },
  // @Isagi 3-2 @Bachira
  {
    regex: new RegExp(`${MENTION}\\s*(\\d+)\\s*[-:]\\s*(\\d+)\\s*${MENTION}`, 'i'),
    map: (m) => ({ p1: m[1], p2: m[4], s1: Number(m[2]), s2: Number(m[3]) }),
  },
];

const getKey = (guildId) => `${KEY_PREFIX}${guildId}`;

function normalize(state) {
  const normalized = { ...DEFAULT_STATE, ...(state || {}) };
  normalized.matches = Array.isArray(normalized.matches) ? normalized.matches : [];
  normalized.nextId = Number(normalized.nextId) || normalized.matches.length + 1;
  return normalized;
}

// One queue per guild so two results posted at the same moment can't overwrite each other.
const locks = new Map();
function withLock(guildId, task) {
  const previous = locks.get(guildId) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  locks.set(guildId, next);
  next
    .finally(() => {
      if (locks.get(guildId) === next) locks.delete(guildId);
    })
    .catch(() => {});
  return next;
}

export async function getMatchConfig(client, guildId) {
  try {
    return normalize(await client.db.get(getKey(guildId)));
  } catch (error) {
    logger.error('Failed to load match log config:', { guildId, error });
    return normalize();
  }
}

export async function saveMatchConfig(client, guildId, state) {
  const normalized = normalize(state);
  await client.db.set(getKey(guildId), normalized);
  return normalized;
}

export async function setupMatchLog(client, guildId, { resultsChannelId, logChannelId, refRoleId }) {
  return withLock(guildId, async () => {
    const config = await getMatchConfig(client, guildId);
    return saveMatchConfig(client, guildId, {
      ...config,
      enabled: true,
      resultsChannelId,
      logChannelId,
      refRoleId: refRoleId || null,
    });
  });
}

export async function setCommentary(client, guildId, enabled) {
  return withLock(guildId, async () => {
    const config = await getMatchConfig(client, guildId);
    return saveMatchConfig(client, guildId, { ...config, commentaryEnabled: Boolean(enabled) });
  });
}

export async function disableMatchLog(client, guildId) {
  return withLock(guildId, async () => {
    const config = await getMatchConfig(client, guildId);
    return saveMatchConfig(client, guildId, { ...config, enabled: false });
  });
}

export function parseMatchResult(content) {
  for (const { regex, map } of PATTERNS) {
    const match = content.match(regex);
    if (match) return map(match);
  }
  return null;
}

export async function recordMatch(client, guildId, data) {
  return withLock(guildId, async () => {
    const config = await getMatchConfig(client, guildId);
    const { player1, player2, score1, score2, reportedBy, messageId = null, source = 'message' } = data;

    if (player1 === player2) {
      return { ok: false, reason: 'A player cannot play against themselves.' };
    }
    if (score1 === score2) {
      return { ok: false, reason: 'Draws are not allowed, there has to be a winner.' };
    }
    if (messageId && config.matches.some((m) => m.messageId === messageId)) {
      return { ok: false, reason: 'That result was already logged.', duplicate: true };
    }

    const match = {
      id: config.nextId,
      player1,
      player2,
      score1,
      score2,
      winner: score1 > score2 ? player1 : player2,
      reportedBy,
      messageId,
      source,
      time: new Date().toISOString(),
    };

    config.matches.push(match);
    config.nextId += 1;
    await saveMatchConfig(client, guildId, config);
    return { ok: true, match, config };
  });
}

export async function recordTeamMatch(client, guildId, data) {
  return withLock(guildId, async () => {
    const config = await getMatchConfig(client, guildId);
    const { team1, team2, score1, score2, reportedBy } = data;

    if (team1.name.toLowerCase() === team2.name.toLowerCase()) {
      return { ok: false, reason: 'A team cannot play against itself.' };
    }
    if (score1 === score2) {
      return { ok: false, reason: 'Draws are not allowed, there has to be a winner.' };
    }

    const match = {
      id: config.nextId,
      type: 'team',
      team1,
      team2,
      score1,
      score2,
      winner: score1 > score2 ? team1.name : team2.name,
      reportedBy,
      source: 'command',
      time: new Date().toISOString(),
    };

    config.matches.push(match);
    config.nextId += 1;
    await saveMatchConfig(client, guildId, config);
    return { ok: true, match, config };
  });
}

export function parseMentionIds(text) {
  if (!text) return [];
  return [...new Set([...text.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))];
}

export async function removeMatch(client, guildId, id) {
  return withLock(guildId, async () => {
    const config = await getMatchConfig(client, guildId);
    const index = config.matches.findIndex((m) => m.id === id);
    if (index === -1) return null;
    const [removed] = config.matches.splice(index, 1);
    await saveMatchConfig(client, guildId, config);
    return removed;
  });
}

export function buildMatchEmbed(match, reporterTag) {
  const footer = reporterTag ? { text: `Reported by ${reporterTag}` } : null;

  if (match.type === 'team') {
    const fields = [
      { name: 'Teams', value: `**${match.team1.name}** vs **${match.team2.name}**` },
      { name: 'Score', value: `${match.score1} - ${match.score2}`, inline: true },
      { name: 'Winner', value: `**${match.winner}**`, inline: true },
    ];
    if (match.team1.players?.length) {
      fields.push({ name: `${match.team1.name} roster`, value: match.team1.players.map((id) => `<@${id}>`).join(' ') });
    }
    if (match.team2.players?.length) {
      fields.push({ name: `${match.team2.name} roster`, value: match.team2.players.map((id) => `<@${id}>`).join(' ') });
    }
    return createEmbed({ title: `Team Match #${match.id}`, color: 'primary', fields, footer, timestamp: true });
  }

  return createEmbed({
    title: `Match #${match.id}`,
    color: 'primary',
    fields: [
      { name: 'Players', value: `<@${match.player1}> vs <@${match.player2}>` },
      { name: 'Score', value: `${match.score1} - ${match.score2}`, inline: true },
      { name: 'Winner', value: `<@${match.winner}>`, inline: true },
    ],
    footer,
    timestamp: true,
  });
}

async function resolveName(guild, userId) {
  try {
    const member = await guild.members.fetch(userId);
    return member.displayName;
  } catch {
    return 'a player';
  }
}

async function postCommentary(guild, sentMessage, match) {
  let facts;
  if (match.type === 'team') {
    facts = { type: 'team', nameA: match.team1.name, nameB: match.team2.name, scoreA: match.score1, scoreB: match.score2 };
  } else {
    const [nameA, nameB] = await Promise.all([resolveName(guild, match.player1), resolveName(guild, match.player2)]);
    facts = { type: 'player', nameA, nameB, scoreA: match.score1, scoreB: match.score2 };
  }

  const commentary = await generateMatchCommentary(facts);
  if (!commentary) return;

  await sentMessage.reply({
    content: `**Ego Jinpachi:** ${commentary}`,
    allowedMentions: { parse: [], repliedUser: false },
  });
}

export async function postMatchLog(client, config, match, reporterTag) {
  if (!config.logChannelId) return;
  try {
    const channel = await client.channels.fetch(config.logChannelId);
    const sent = await channel.send({ embeds: [buildMatchEmbed(match, reporterTag)] });

    // Fire and forget so logging is never delayed or broken by the AI call.
    if (config.commentaryEnabled !== false && isCommentaryAvailable()) {
      postCommentary(channel.guild, sent, match).catch((error) =>
        logger.warn('Failed to post match commentary:', error?.message || error),
      );
    }
  } catch (error) {
    logger.error('Failed to post match log:', error);
  }
}

export function buildLeaderboard(config, limit = 15) {
  const stats = new Map();
  const entry = (id) => {
    if (!stats.has(id)) stats.set(id, { id, played: 0, wins: 0, losses: 0, gf: 0, ga: 0 });
    return stats.get(id);
  };

  for (const m of config.matches) {
    if (m.type === 'team') continue;
    const a = entry(m.player1);
    const b = entry(m.player2);
    a.played += 1;
    b.played += 1;
    a.gf += m.score1;
    a.ga += m.score2;
    b.gf += m.score2;
    b.ga += m.score1;
    if (m.winner === m.player1) {
      a.wins += 1;
      b.losses += 1;
    } else {
      b.wins += 1;
      a.losses += 1;
    }
  }

  return [...stats.values()]
    .sort((x, y) => y.wins - x.wins || y.gf - y.ga - (x.gf - x.ga) || y.gf - x.gf)
    .slice(0, limit)
    .map((s, i) => {
      const gd = s.gf - s.ga;
      return `**${i + 1}.** <@${s.id}> | ${s.wins}W ${s.losses}L | GD ${gd > 0 ? '+' : ''}${gd}`;
    });
}

export function buildTeamLeaderboard(config, limit = 15) {
  const stats = new Map();
  const entry = (name) => {
    const key = name.toLowerCase();
    if (!stats.has(key)) stats.set(key, { name, wins: 0, losses: 0, gf: 0, ga: 0 });
    return stats.get(key);
  };

  for (const m of config.matches) {
    if (m.type !== 'team') continue;
    const a = entry(m.team1.name);
    const b = entry(m.team2.name);
    a.gf += m.score1;
    a.ga += m.score2;
    b.gf += m.score2;
    b.ga += m.score1;
    if (m.score1 > m.score2) {
      a.wins += 1;
      b.losses += 1;
    } else {
      b.wins += 1;
      a.losses += 1;
    }
  }

  return [...stats.values()]
    .sort((x, y) => y.wins - x.wins || y.gf - y.ga - (x.gf - x.ga) || y.gf - x.gf)
    .slice(0, limit)
    .map((s, i) => {
      const gd = s.gf - s.ga;
      return `**${i + 1}.** **${s.name}** | ${s.wins}W ${s.losses}L | GD ${gd > 0 ? '+' : ''}${gd}`;
    });
}

// Called from messageCreate. Returns true if the message was a match result.
export async function handleMatchResultMessage(message, client) {
  try {
    const config = await getMatchConfig(client, message.guild.id);
    if (!config.enabled || !config.resultsChannelId || message.channel.id !== config.resultsChannelId) {
      return false;
    }

    const parsed = parseMatchResult(message.content);
    if (!parsed) return false;

    const isStaff =
      message.member?.permissions?.has('ManageGuild') ||
      (config.refRoleId && message.member?.roles?.cache?.has(config.refRoleId));

    if (config.refRoleId && !isStaff) {
      await message.react('❌').catch(() => {});
      await message.reply('Only refs can post match results.').catch(() => {});
      return true;
    }

    const result = await recordMatch(client, message.guild.id, {
      player1: parsed.p1,
      player2: parsed.p2,
      score1: parsed.s1,
      score2: parsed.s2,
      reportedBy: message.author.id,
      messageId: message.id,
      source: 'message',
    });

    if (!result.ok) {
      if (!result.duplicate) {
        await message.react('❌').catch(() => {});
        await message.reply(result.reason).catch(() => {});
      }
      return true;
    }

    await postMatchLog(client, result.config, result.match, message.author.username);
    await message.react('✅').catch(() => {});
    return true;
  } catch (error) {
    logger.error('Error handling match result message:', error);
    return false;
  }
}
