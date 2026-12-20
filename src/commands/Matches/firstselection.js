import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags } from 'discord.js';
import { createEmbed, successEmbed, infoEmbed } from '../../utils/embeds.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { replyUserError, ErrorTypes } from '../../utils/errorHandler.js';
import { logger } from '../../utils/logger.js';
import { isCommentaryAvailable } from '../../services/matchCommentary.js';
import {
  getMatchConfig,
  setupMatchLog,
  disableMatchLog,
  setCommentary,
  recordMatch,
  recordTeamMatch,
  parseMentionIds,
  removeMatch,
  buildLeaderboard,
  buildTeamLeaderboard,
  postMatchLog,
} from '../../services/matchLogService.js';

const PUBLIC_SUBCOMMANDS = new Set(['leaderboard']);
const ADMIN_SUBCOMMANDS = new Set(['setup', 'disable', 'start', 'commentary']);

// Edit this text to change the First Selection kickoff message.
const START_TITLE = 'THE FIRST SELECTION HAS STARTED';
const START_TEXT = [
  '**It begins. The First Selection is LIVE, starting right now.**',
  '',
  'Listen carefully, RE:SHACKLES.',
  '',
  'Every one of you walked in here believing you were special. Most of you are not. From this moment the weak will be separated from the strong, and I will not shed a single tear for the ones who are cut.',
  '',
  'No one is coming to carry you. No teammate will save you, and no excuse will be accepted. Win your matches, devour the opponent in front of you, and prove that you deserve to call yourself a worthy player.',
  '',
  'The clock is already running. Show me your ego, or disappear.',
].join('\n');

export default {
  slashOnly: true,
  category: 'Matches',

  data: new SlashCommandBuilder()
    .setName('firstselection')
    .setDescription('Log and manage First Selection matches')
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName('setup')
        .setDescription('Set the results channel and log channel')
        .addChannelOption((o) =>
          o.setName('results_channel').setDescription('Where results are posted (auto-detected)').setRequired(true).addChannelTypes(ChannelType.GuildText),
        )
        .addChannelOption((o) =>
          o.setName('log_channel').setDescription('Where match logs are sent').setRequired(true).addChannelTypes(ChannelType.GuildText),
        )
        .addRoleOption((o) =>
          o.setName('ref_role').setDescription('If set, only this role can post results'),
        ),
    )
    .addSubcommand((sub) => sub.setName('disable').setDescription('Turn off automatic match logging'))
    .addSubcommand((sub) =>
      sub
        .setName('commentary')
        .setDescription('Turn Ego Jinpachi AI match commentary on or off')
        .addBooleanOption((o) => o.setName('enabled').setDescription('On or off').setRequired(true)),
    )
    .addSubcommand((sub) => sub.setName('status').setDescription('View current match logging settings'))
    .addSubcommand((sub) =>
      sub
        .setName('result')
        .setDescription('Manually log a match result')
        .addUserOption((o) => o.setName('player1').setDescription('First player').setRequired(true))
        .addIntegerOption((o) => o.setName('score1').setDescription('First player score').setRequired(true).setMinValue(0))
        .addUserOption((o) => o.setName('player2').setDescription('Second player').setRequired(true))
        .addIntegerOption((o) => o.setName('score2').setDescription('Second player score').setRequired(true).setMinValue(0)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('undo')
        .setDescription('Remove a logged match by its number')
        .addIntegerOption((o) => o.setName('id').setDescription('Match number').setRequired(true).setMinValue(1)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('teammatch')
        .setDescription('Log a team vs team match')
        .addStringOption((o) => o.setName('team1').setDescription('First team name').setRequired(true).setMaxLength(50))
        .addIntegerOption((o) => o.setName('score1').setDescription('First team score').setRequired(true).setMinValue(0))
        .addStringOption((o) => o.setName('team2').setDescription('Second team name').setRequired(true).setMaxLength(50))
        .addIntegerOption((o) => o.setName('score2').setDescription('Second team score').setRequired(true).setMinValue(0))
        .addStringOption((o) => o.setName('team1_players').setDescription('Mention team 1 players, e.g. @a @b @c').setMaxLength(500))
        .addStringOption((o) => o.setName('team2_players').setDescription('Mention team 2 players, e.g. @d @e @f').setMaxLength(500)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('leaderboard')
        .setDescription('Show the First Selection standings')
        .addStringOption((o) =>
          o
            .setName('type')
            .setDescription('Which standings to show')
            .addChoices({ name: 'Players', value: 'players' }, { name: 'Teams', value: 'teams' }),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('start')
        .setDescription('Announce the start of the First Selection and ping everyone')
        .addChannelOption((o) =>
          o.setName('channel').setDescription('Channel to announce in').setRequired(true).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
        )
        .addStringOption((o) => o.setName('details').setDescription('Extra info such as times or rules').setMaxLength(1000)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('announce')
        .setDescription('Send an announcement embed to a channel')
        .addChannelOption((o) =>
          o.setName('channel').setDescription('Channel to post in').setRequired(true).addChannelTypes(ChannelType.GuildText),
        )
        .addStringOption((o) => o.setName('message').setDescription('Announcement text').setRequired(true).setMaxLength(2000))
        .addStringOption((o) => o.setName('title').setDescription('Announcement title').setMaxLength(100))
        .addRoleOption((o) => o.setName('ping').setDescription('Role to ping')),
    ),

  async execute(interaction) {
    try {
      const subcommand = interaction.options.getSubcommand();

      const deferOptions = PUBLIC_SUBCOMMANDS.has(subcommand) ? {} : { flags: MessageFlags.Ephemeral };
      const deferSuccess = await InteractionHelper.safeDefer(interaction, deferOptions);
      if (!deferSuccess) {
        logger.warn('firstselection defer failed', { userId: interaction.user.id, guildId: interaction.guildId });
        return;
      }

      const client = interaction.client;
      const guildId = interaction.guildId;
      const config = await getMatchConfig(client, guildId);

      const isAdmin = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
      const isRef = config.refRoleId && interaction.member?.roles?.cache?.has(config.refRoleId);

      if (ADMIN_SUBCOMMANDS.has(subcommand) && !isAdmin) {
        return await replyUserError(interaction, {
          type: ErrorTypes.PERMISSION,
          message: 'You need the **Manage Server** permission to use this.',
        });
      }
      if (!PUBLIC_SUBCOMMANDS.has(subcommand) && subcommand !== 'status' && !ADMIN_SUBCOMMANDS.has(subcommand) && !isAdmin && !isRef) {
        return await replyUserError(interaction, {
          type: ErrorTypes.PERMISSION,
          message: 'Only refs or staff can use this.',
        });
      }

      if (subcommand === 'setup') {
        const results = interaction.options.getChannel('results_channel');
        const log = interaction.options.getChannel('log_channel');
        const refRole = interaction.options.getRole('ref_role');

        await setupMatchLog(client, guildId, {
          resultsChannelId: results.id,
          logChannelId: log.id,
          refRoleId: refRole?.id || null,
        });

        return await InteractionHelper.safeEditReply(interaction, {
          embeds: [
            successEmbed(
              'Match Logging Enabled',
              `Results posted in ${results} are logged automatically and sent to ${log}.\n` +
                `Format: \`@player1 vs @player2 3-2\`\n` +
                (refRole ? `Only ${refRole} can post results.` : 'Anyone can post results in that channel.'),
            ),
          ],
        });
      }

      if (subcommand === 'disable') {
        await disableMatchLog(client, guildId);
        return await InteractionHelper.safeEditReply(interaction, {
          embeds: [successEmbed('Match Logging Disabled', 'Automatic match logging is now off. Saved matches are kept.')],
        });
      }

      if (subcommand === 'commentary') {
        const enabled = interaction.options.getBoolean('enabled');
        await setCommentary(client, guildId, enabled);
        const note = enabled && !isCommentaryAvailable()
          ? '\nNote: the bot has no AI key set up yet, so no commentary will be posted until ANTHROPIC_API_KEY is added.'
          : '';
        return await InteractionHelper.safeEditReply(interaction, {
          embeds: [successEmbed('Match Commentary', `Ego commentary is now **${enabled ? 'on' : 'off'}**.${note}`)],
        });
      }

      if (subcommand === 'status') {
        return await InteractionHelper.safeEditReply(interaction, {
          embeds: [
            createEmbed({
              title: 'Match Logging Status',
              color: 'primary',
              fields: [
                { name: 'Enabled', value: config.enabled ? 'Yes' : 'No', inline: true },
                { name: 'Results channel', value: config.resultsChannelId ? `<#${config.resultsChannelId}>` : 'Not set', inline: true },
                { name: 'Log channel', value: config.logChannelId ? `<#${config.logChannelId}>` : 'Not set', inline: true },
                { name: 'Ref role', value: config.refRoleId ? `<@&${config.refRoleId}>` : 'Anyone can post', inline: true },
                {
                  name: 'Ego commentary',
                  value: config.commentaryEnabled === false ? 'Off' : isCommentaryAvailable() ? 'On' : 'On (no AI key set)',
                  inline: true,
                },
                { name: 'Matches logged', value: `${config.matches.length}`, inline: true },
              ],
            }),
          ],
        });
      }

      if (subcommand === 'result') {
        const p1 = interaction.options.getUser('player1');
        const p2 = interaction.options.getUser('player2');
        const score1 = interaction.options.getInteger('score1');
        const score2 = interaction.options.getInteger('score2');

        const result = await recordMatch(client, guildId, {
          player1: p1.id,
          player2: p2.id,
          score1,
          score2,
          reportedBy: interaction.user.id,
          source: 'command',
        });

        if (!result.ok) {
          return await replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: result.reason });
        }

        await postMatchLog(client, result.config, result.match, interaction.user.username);
        return await InteractionHelper.safeEditReply(interaction, {
          embeds: [successEmbed('Match Logged', `Match **#${result.match.id}** saved.`)],
        });
      }

      if (subcommand === 'teammatch') {
        const team1 = { name: interaction.options.getString('team1').trim(), players: parseMentionIds(interaction.options.getString('team1_players')) };
        const team2 = { name: interaction.options.getString('team2').trim(), players: parseMentionIds(interaction.options.getString('team2_players')) };
        const score1 = interaction.options.getInteger('score1');
        const score2 = interaction.options.getInteger('score2');

        const result = await recordTeamMatch(client, guildId, {
          team1,
          team2,
          score1,
          score2,
          reportedBy: interaction.user.id,
        });

        if (!result.ok) {
          return await replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: result.reason });
        }

        await postMatchLog(client, result.config, result.match, interaction.user.username);
        return await InteractionHelper.safeEditReply(interaction, {
          embeds: [successEmbed('Team Match Logged', `Match **#${result.match.id}** saved: **${team1.name}** ${score1} - ${score2} **${team2.name}**.`)],
        });
      }

      if (subcommand === 'start') {
        const channel = interaction.options.getChannel('channel');
        const details = interaction.options.getString('details');

        const embed = createEmbed({
          title: START_TITLE,
          description: START_TEXT,
          color: 'error',
          fields: details ? [{ name: 'Details', value: details }] : [],
          footer: { text: 'Ego Jinpachi | RE:SHACKLES' },
          timestamp: true,
        });

        await channel.send({
          content: '@everyone **THE FIRST SELECTION HAS STARTED!**',
          embeds: [embed],
          allowedMentions: { parse: ['everyone'] },
        });

        return await InteractionHelper.safeEditReply(interaction, {
          embeds: [successEmbed('First Selection Started', `The announcement was posted in ${channel}.`)],
        });
      }

      if (subcommand === 'undo') {
        const id = interaction.options.getInteger('id');
        const removed = await removeMatch(client, guildId, id);
        if (!removed) {
          return await replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: `No match found with number **${id}**.` });
        }
        return await InteractionHelper.safeEditReply(interaction, {
          embeds: [
            successEmbed(
              'Match Removed',
              removed.type === 'team'
                ? `Match **#${id}** (**${removed.team1.name}** vs **${removed.team2.name}**) was removed.`
                : `Match **#${id}** (<@${removed.player1}> vs <@${removed.player2}>) was removed.`,
            ),
          ],
        });
      }

      if (subcommand === 'leaderboard') {
        const showTeams = interaction.options.getString('type') === 'teams';
        const lines = showTeams ? buildTeamLeaderboard(config) : buildLeaderboard(config);
        return await InteractionHelper.safeEditReply(interaction, {
          embeds: [
            createEmbed({
              title: showTeams ? 'First Selection Team Standings' : 'First Selection Standings',
              description: lines.length > 0 ? lines.join('\n') : 'No matches have been logged yet.',
              color: 'primary',
            }),
          ],
        });
      }

      if (subcommand === 'announce') {
        const channel = interaction.options.getChannel('channel');
        const text = interaction.options.getString('message');
        const title = interaction.options.getString('title') || 'Announcement';
        const ping = interaction.options.getRole('ping');

        await channel.send({
          content: ping ? `${ping}` : undefined,
          embeds: [createEmbed({ title, description: text, color: 'primary', timestamp: true })],
          allowedMentions: ping ? { roles: [ping.id] } : { parse: [] },
        });

        return await InteractionHelper.safeEditReply(interaction, {
          embeds: [infoEmbed('Announcement Sent', `Posted in ${channel}.`)],
        });
      }

      return await replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: 'Unknown action.' });
    } catch (error) {
      logger.error('firstselection command error:', error);
      return await replyUserError(interaction, {
        type: ErrorTypes.UNKNOWN,
        message: 'Something went wrong while handling that command.',
      });
    }
  },
};
