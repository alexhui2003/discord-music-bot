require('dotenv').config();

const {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
} = require('discord.js');

const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  StreamType,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  getVoiceConnection,
} = require('@discordjs/voice');

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

// One queue/player state per Discord server.
const players = new Map();
const queues = new Map();

const ytDlpPath = path.join(
  __dirname,
  'node_modules',
  '@distube',
  'yt-dlp',
  'bin',
  'yt-dlp'
);

const cookiePath =
  process.env.YTDLP_COOKIES_PATH || path.join(__dirname, 'cookies.txt');

/**
 * yt-dlp -> FFmpeg -> Ogg/Opus -> Discord
 */
function getAudioStream(url) {
  const ytdlpArgs = [
    url,

    // Prefer M4A, then fall back to another audio format.
    '-f',
    'bestaudio[ext=m4a]/bestaudio/best',

    '--no-playlist',
    '--force-ipv4',

    // Retry transient network errors.
    '--retries',
    '3',
    '--fragment-retries',
    '3',

    // Stream directly to stdout.
    '-o',
    '-',
  ];

  if (fs.existsSync(cookiePath)) {
    ytdlpArgs.push('--cookies', cookiePath);
  }

  // This client worked in your manual test.
  ytdlpArgs.push(
    '--extractor-args',
    'youtube:player_client=web_embedded'
  );

  console.log('🎵 yt-dlp stream command:', ytdlpArgs.join(' '));

  const ytdlp = spawn(ytDlpPath, ytdlpArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const ffmpeg = spawn('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',

    // Read media from yt-dlp.
    '-i',
    'pipe:0',

    // Discord-compatible Opus.
    '-vn',
    '-c:a',
    'libopus',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-b:a',
    '128k',

    // Ogg container for StreamType.OggOpus.
    '-f',
    'ogg',
    'pipe:1',
  ]);

  // yt-dlp -> FFmpeg
  ytdlp.stdout.pipe(ffmpeg.stdin);

  // Prevent EPIPE from killing the Node process when
  // FFmpeg is intentionally stopped during !skip / !stop.
  ffmpeg.stdin.on('error', (error) => {
    if (error.code === 'EPIPE') {
      console.log('ℹ️ FFmpeg stdin closed normally');
      return;
    }

    console.error('❌ FFmpeg stdin error:', error);
  });

  ffmpeg.stdout.on('error', (error) => {
    if (error.code === 'EPIPE') {
      console.log('ℹ️ FFmpeg stdout closed normally');
      return;
    }

    console.error('❌ FFmpeg stdout error:', error);
  });
  ytdlp.stderr.on('data', (data) => {
    const msg = data.toString().trim();

    if (msg) {
      console.error(`[yt-dlp] ${msg}`);
    }
  });

  ffmpeg.stderr.on('data', (data) => {
    const msg = data.toString().trim();

    if (msg) {
      console.error(`[ffmpeg] ${msg}`);
    }
  });

  ytdlp.on('error', (error) => {
    console.error('❌ yt-dlp process error:', error);
  });

  ffmpeg.on('error', (error) => {
    console.error('❌ ffmpeg process error:', error);
  });

  ytdlp.on('exit', (code, signal) => {
    console.log(`yt-dlp exited: code=${code}, signal=${signal}`);

    if (code !== 0 && code !== null) {
      try {
        ffmpeg.stdin.destroy();
      } catch {}
    }
  });

  ffmpeg.on('exit', (code, signal) => {
    console.log(
      `ffmpeg exited: code=${code}, signal=${signal}`
    );

    if (!ytdlp.killed) {
      try {
        ytdlp.kill('SIGTERM');
      } catch {}
    }
  });

  return ffmpeg.stdout;
}

function formatDuration(duration) {
  if (!duration) return 'Unknown';

  if (typeof duration === 'object') {
    if (typeof duration.seconds === 'number') {
      duration = duration.seconds;
    } else if (typeof duration.timestamp === 'string') {
      return duration.timestamp;
    } else {
      return 'Unknown';
    }
  }

  // yt-search may already give us something like "3:42".
  if (typeof duration === 'string') {
    return duration;
  }

  if (typeof duration !== 'number' || !Number.isFinite(duration)) {
    return 'Unknown';
  }

  const totalSeconds = Math.floor(duration);

  const hours = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function getQueue(guildId) {
  if (!queues.has(guildId)) {
    queues.set(guildId, []);
  }

  return queues.get(guildId);
}

async function disconnectGuild(guildId, clearQueue = true) {
  const playerData = players.get(guildId);

  if (playerData) {
    try {
      playerData.audioPlayer.stop(true);
    } catch {}

    try {
      playerData.connection.destroy();
    } catch {}

    players.delete(guildId);
  }

  if (clearQueue) {
    queues.delete(guildId);
  }
}

/**
 * Play the first song in the queue.
 */
async function playNext(guildId) {
  const queue = queues.get(guildId);
  const playerData = players.get(guildId);

  if (!queue || queue.length === 0) {
    console.log(`📭 [${guildId}] Queue empty`);

    await disconnectGuild(guildId, true);

    return false;
  }

  if (!playerData) {
    console.error(`❌ [${guildId}] Player does not exist`);
    return false;
  }

  const song = queue[0];

  console.log(`🎵 [${guildId}] Now playing: ${song.title}`);
  console.log(`📋 [${guildId}] Queue size: ${queue.length}`);

  try {
    const stream = getAudioStream(song.url);

    const resource = createAudioResource(stream, {
      inputType: StreamType.OggOpus,
      inlineVolume: true,
    });

    resource.volume.setVolume(0.8);

    playerData.currentSong = song;
    playerData.resource = resource;

    playerData.audioPlayer.play(resource);

    // Send now playing message.
    if (song.textChannel) {
      try {
        const embed = new EmbedBuilder()
          .setColor(0x00ff00)
          .setTitle('🎵 Now Playing')
          .setDescription(`**${song.title}**`)
          .addFields(
            {
              name: '⏱️ Duration',
              value: song.duration || 'Unknown',
              inline: true,
            },
            {
              name: '📋 In Queue',
              value: String(Math.max(queue.length - 1, 0)),
              inline: true,
            }
          )
          .setFooter({
            text: `Requested by ${song.requesterName}`,
          });

        await song.textChannel.send({
          embeds: [embed],
        });
      } catch (error) {
        console.error(
          '⚠️ Could not send now-playing message:',
          error.message
        );
      }
    }

    return true;
  } catch (error) {
    console.error(
      `❌ [${guildId}] Error starting "${song.title}":`,
      error
    );

    // Remove failed song.
    queue.shift();

    // Try next song.
    return playNext(guildId);
  }
}

/**
 * Set up audio player events.
 */
function setupPlayerListeners(guildId, audioPlayer) {
  audioPlayer.on(AudioPlayerStatus.Idle, async () => {
    const queue = queues.get(guildId);
    const playerData = players.get(guildId);

    console.log(`⏹️ [${guildId}] Track ended`);

    if (!playerData) {
      return;
    }

    // ----------------------------------------------------------
    // SKIP
    // ----------------------------------------------------------

    if (playerData.skipRequested) {
      playerData.skipRequested = false;

      console.log(
        `⏭️ [${guildId}] Processing skipped track`
      );

      if (!queue || queue.length === 0) {
        console.log(
          `📭 [${guildId}] Queue empty after skip`
        );

        await disconnectGuild(guildId, true);
        return;
      }

      await playNext(guildId);
      return;
    }

    // ----------------------------------------------------------
    // NORMAL TRACK END
    // ----------------------------------------------------------

    if (queue && queue.length > 0) {
      // Remove the song that just finished.
      queue.shift();
    }

    if (!queue || queue.length === 0) {
      console.log(
        `📭 [${guildId}] Queue empty, disconnecting`
      );

      await disconnectGuild(guildId, true);
      return;
    }

    await playNext(guildId);
  });
}

/**
 * Create or reuse a voice connection.
 */
async function ensureVoiceConnection(message) {
  const guildId = message.guildId;
  const voiceChannel = message.member.voice.channel;

  if (!voiceChannel) {
    throw new Error('You need to be in a voice channel!');
  }

  let playerData = players.get(guildId);

  // Already connected.
  if (playerData) {
    const currentChannelId =
      playerData.connection.joinConfig.channelId;

    // Same channel -> reuse.
    if (currentChannelId === voiceChannel.id) {
      return playerData;
    }

    // Different channel -> move.
    playerData.ignoreIdle = true;

    try {
      playerData.audioPlayer.stop(true);
    } catch {}

    try {
      playerData.connection.destroy();
    } catch {}

    players.delete(guildId);
  }

  // Remove any stale connection.
  const existingConnection = getVoiceConnection(guildId);

  if (existingConnection) {
    try {
      existingConnection.destroy();
    } catch {}
  }

  // Join voice channel.
  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId,
    adapterCreator: message.guild.voiceAdapterCreator,
    selfDeaf: true,
  });

  const audioPlayer = createAudioPlayer();

  playerData = {
    connection,
    audioPlayer,
    resource: null,
    currentSong: null,
    ignoreIdle: false,
  };

  players.set(guildId, playerData);

  connection.subscribe(audioPlayer);

  setupPlayerListeners(guildId, audioPlayer);

  connection.on(VoiceConnectionStatus.Ready, () => {
    console.log(`🔊 [${guildId}] Voice connection ready`);
  });

  connection.on(VoiceConnectionStatus.Disconnected, () => {
    console.log(`🔌 [${guildId}] Voice connection disconnected`);
  });

  connection.on('error', (error) => {
    console.error(
      `❌ [${guildId}] Voice connection error:`,
      error
    );
  });

  return playerData;
}

client.once('ready', () => {
  console.log(`✅ Logged in as ${client.user.tag}`);
  console.log('📢 Bot is ready! Use !play to start.');
  console.log('🔧 yt-dlp path:', ytDlpPath);
  console.log('🔧 Cookie path:', cookiePath);

  if (!fs.existsSync(ytDlpPath)) {
    console.error(
      '❌ yt-dlp executable not found:',
      ytDlpPath
    );
  }
});

function searchYouTube(query) {
  return new Promise((resolve, reject) => {
    const args = [
      `ytsearch1:${query}`,

      '--dump-single-json',
      '--flat-playlist',
      '--skip-download',
      '--no-warnings',
      '--force-ipv4',

      '--extractor-args',
      'youtube:player_client=web_embedded',
    ];

    if (fs.existsSync(cookiePath)) {
      args.push('--cookies', cookiePath);
    }

    console.log(
      '🔎 yt-dlp search:',
      args.join(' ')
    );

    const process = spawn(ytDlpPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    process.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    process.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    process.on('error', (error) => {
      reject(error);
    });

    process.on('close', (code) => {
      if (code !== 0) {
        console.error(
          '[yt-dlp search]',
          stderr.trim()
        );

        return reject(
          new Error(
            `yt-dlp search failed with code ${code}`
          )
        );
      }

      try {
        const result = JSON.parse(stdout);

        const entry =
          result.entries?.[0] || result;

        if (!entry || !entry.id) {
          return reject(
            new Error(
              `No YouTube results found for "${query}"`
            )
          );
        }

        const title =
          typeof entry.title === 'string'
            ? entry.title
            : query;

        resolve({
          url: `https://youtube.com/watch?v=${entry.id}`,
          title,
          duration:
            entry.duration_string ||
            formatDuration(entry.duration),
        });
      } catch (error) {
        console.error(
          '❌ Failed to parse yt-dlp search result:',
          stdout
        );

        reject(error);
      }
    });
  });
}

client.on('messageCreate', async (message) => {
  try {
    if (message.author.bot) return;
    if (!message.guild) return;
    if (!message.content.startsWith('!')) return;

    const args = message.content
      .slice(1)
      .trim()
      .split(/ +/);

    const command = (args.shift() || '').toLowerCase();

    const member = message.member;
    const guildId = message.guildId;

    // ==========================================================
    // !play
    // ==========================================================

    if (command === 'play') {
      if (!args.length) {
        return message.reply(
          '❌ Please provide a song name or URL!\n' +
          'Example: `!play Bohemian Rhapsody`'
        );
      }

      if (!member.voice.channel) {
        return message.reply(
          '❌ You need to be in a voice channel!'
        );
      }

      const query = args.join(' ');

      console.log(
        `🎵 [${guildId}] Play command: ${query}`
      );

      const searchingMsg = await message.reply(
        '🔍 Searching for your song...'
      );

      let videoUrl = query;
      let title = query;
      let duration = 'Unknown';

      try {
        // Search YouTube when it's not already a URL.
        if (
	  !query.includes('youtube.com') &&
	  !query.includes('youtu.be') &&
	  !query.includes('soundcloud.com')
	) {
	  const result = await searchYouTube(query);

	  videoUrl = result.url;
	  title = result.title;
	  duration = result.duration || 'Unknown';
	};

        console.log(
          `🎵 [${guildId}] Video URL: ${videoUrl}`
        );

        // Make sure we're in voice.
        await ensureVoiceConnection(message);

        const queue = getQueue(guildId);

        const wasEmpty = queue.length === 0;

        const song = {
          url: videoUrl,
          title,
          duration,
          requesterName: message.author.username,
          textChannel: message.channel,
        };

        // Add song.
        queue.push(song);

        console.log(
          `📋 [${guildId}] Added to queue: ${title}`
        );

        console.log(
          `📋 [${guildId}] Queue position: ${queue.length}`
        );

        const playerData = players.get(guildId);

        const isIdle =
          playerData &&
          playerData.audioPlayer.state.status ===
            AudioPlayerStatus.Idle;

        // Start immediately if nothing is playing.
        if (wasEmpty && isIdle) {
          await searchingMsg.delete().catch(() => {});

          await playNext(guildId);

          return;
        }

        // Already playing -> queue it.
        await searchingMsg.edit(
          `✅ Added to queue: **${title}**\n` +
          `📋 Position: **#${queue.length}**`
        );
      } catch (error) {
        console.error(
          `❌ [${guildId}] Play error:`,
          error
        );

        const queue = queues.get(guildId);

        // Remove the item if it was added before failure.
        if (
          queue &&
          queue.length > 0 &&
          queue[queue.length - 1]?.url === videoUrl
        ) {
          queue.pop();
        }

        await searchingMsg
          .edit(
            `❌ Error: ${
              error.message || 'Unknown error'
            }`
          )
          .catch(() => {});
      }

      return;
    }

    // ==========================================================
    // !queue
    // ==========================================================

    if (command === 'queue' || command === 'q') {
      const queue = queues.get(guildId);
      const playerData = players.get(guildId);

      if (!queue || queue.length === 0) {
        return message.reply(
          '📭 The queue is empty!'
        );
      }

      const lines = queue.map((song, index) => {
        if (index === 0) {
          return `▶️ **${song.title}** — ${
            song.duration || 'Unknown'
          }`;
        }

        return `${index}. **${song.title}** — ${
          song.duration || 'Unknown'
        }`;
      });

      const currentTitle =
        playerData?.currentSong?.title ||
        queue[0]?.title ||
        'Unknown';

      const embed = new EmbedBuilder()
        .setColor(0x00ff00)
        .setTitle('📋 Music Queue')
        .setDescription(lines.join('\n'))
        .addFields({
          name: '🎵 Current',
          value: `**${currentTitle}**`,
        })
        .setFooter({
          text: `${Math.max(
            queue.length - 1,
            0
          )} song(s) waiting`,
        });

      return message.reply({
        embeds: [embed],
      });
    }

    // ==========================================================
    // !skip
    // ==========================================================

    if (
      command === 'skip' ||
      command === 'next'
    ) {
      const queue = queues.get(guildId);
      const playerData = players.get(guildId);

      if (
        !playerData ||
        !queue ||
        queue.length === 0
      ) {
        return message.reply('❌ Nothing is playing!');
      }

      const skipped = queue[0];

      console.log(
        `⏭️ [${guildId}] Skipping: ${skipped.title}`
      );

      // Tell the Idle handler that this is an intentional skip.
      playerData.skipRequested = true;

      // Remove the current song NOW.
      queue.shift();

      await message.reply(
        `⏭️ Skipped **${skipped.title}**`
      );

      // Stop current playback.
      // The Idle event will start the next song.
      playerData.audioPlayer.stop(true);

      return;
    }
    // ==========================================================
    // !stop / !dc
    // ==========================================================

    if (
      command === 'stop' ||
      command === 'dc'
    ) {
      const playerData = players.get(guildId);
      const queue = queues.get(guildId);

      if (
        !playerData &&
        (!queue || queue.length === 0)
      ) {
        return message.reply(
          '❌ Nothing is playing!'
        );
      }

      if (playerData) {
        playerData.ignoreIdle = true;
      }

      await disconnectGuild(guildId, true);

      return message.reply(
        '⏹️ Stopped and cleared the queue!'
      );
    }

    // ==========================================================
    // !pause
    // ==========================================================

    if (command === 'pause') {
      const playerData = players.get(guildId);

      if (!playerData) {
        return message.reply(
          '❌ Nothing is playing!'
        );
      }

      const paused =
        playerData.audioPlayer.pause();

      if (paused) {
        return message.reply(
          '⏸️ Paused!'
        );
      }

      return message.reply(
        '❌ Could not pause playback.'
      );
    }

    // ==========================================================
    // !resume
    // ==========================================================

    if (command === 'resume') {
      const playerData = players.get(guildId);

      if (!playerData) {
        return message.reply(
          '❌ Nothing is playing!'
        );
      }

      const resumed =
        playerData.audioPlayer.unpause();

      if (resumed) {
        return message.reply(
          '▶️ Resumed!'
        );
      }

      return message.reply(
        '❌ Could not resume playback.'
      );
    }

    // ==========================================================
    // !help
    // ==========================================================

    if (command === 'help') {
      const embed = new EmbedBuilder()
        .setColor(0x00ff00)
        .setTitle('🎵 Music Bot Commands')
        .setDescription(
          '`!play <name or URL>` - Play a song / add it to the queue\n' +
          '`!queue` - Show the current queue\n' +
          '`!skip` - Skip the current song\n' +
          '`!stop` - Stop playback, clear the queue, and leave\n' +
          '`!pause` - Pause\n' +
          '`!resume` - Resume\n' +
          '`!help` - Show this message'
        )
        .setFooter({
          text: '🎵 Simple Bot',
        });

      return message.reply({
        embeds: [embed],
      });
    }
  } catch (error) {
    console.error(
      '❌ messageCreate error:',
      error
    );
  }
});

// ==========================================================
// Clean shutdown
// ==========================================================

async function shutdown() {
  console.log('🛑 Shutting down...');

  const guildIds = [...players.keys()];

  for (const guildId of guildIds) {
    await disconnectGuild(
      guildId,
      true
    );
  }

  client.destroy();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ==========================================================
// Login
// ==========================================================

if (!process.env.DISCORD_TOKEN) {
  console.error(
    '❌ DISCORD_TOKEN is missing from .env'
  );

  process.exit(1);
}

client
  .login(process.env.DISCORD_TOKEN)
  .catch((error) => {
    console.error(
      '❌ Discord login failed:',
      error
    );

    process.exit(1);
  });
