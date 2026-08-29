# Discord Music Bot

A simple Discord bot that plays audio from YouTube in voice channels, using `yt-dlp` piped through `ffmpeg` into Discord's voice API.

## Features / Commands

| Command | Description |
|---|---|
| `!play <name or URL>` | Play a song, or add it to the queue if something's already playing |
| `!queue` / `!q` | Show the current queue |
| `!skip` / `!next` | Skip the current song |
| `!stop` / `!dc` | Stop playback, clear the queue, and disconnect |
| `!pause` | Pause playback |
| `!resume` | Resume playback |
| `!help` | Show the command list |

## Requirements

- [Node.js](https://nodejs.org/) 18 or newer
- [ffmpeg](https://ffmpeg.org/download.html) installed and available on your system `PATH`
- A [Discord bot application](https://discord.com/developers/applications) with a bot token

## Setup

1. **Clone the repo and install dependencies**
   ```bash
   git clone <your-repo-url>
   cd <repo-folder>
   npm install
   ```

   > If you're on a recent npm version (v12+), it may block install scripts for security by default. If `@distube/yt-dlp` doesn't finish setting up automatically, run:
   > ```bash
   > npm approve-scripts @distube/yt-dlp
   > npm rebuild @distube/yt-dlp
   > ```

2. **Create a `.env` file** in the project root:
   ```
   DISCORD_TOKEN=your-bot-token-here
   ```

3. **(Optional) Add YouTube cookies** if you run into "Sign in to confirm you're not a bot" errors — common when self-hosting on a cloud/datacenter server. Export a `cookies.txt` (Netscape format) from a logged-in YouTube session and place it in the project root, or point to it via an env var:
   ```
   YTDLP_COOKIES_PATH=/path/to/cookies.txt
   ```
   **Never commit `cookies.txt`** — it contains live session credentials. It's already excluded via `.gitignore`.

4. **Invite the bot to your server** using the OAuth2 URL generator in the [Discord Developer Portal](https://discord.com/developers/applications) (scopes: `bot`; permissions: View Channels, Send Messages, Embed Links, Connect, Speak).

5. **Run it**
   ```bash
   npm start
   ```
