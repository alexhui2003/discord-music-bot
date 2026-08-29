// Patches @distube/yt-dlp to use android client, cookies, and better formats
const fs = require('fs');
const path = require('path');

const targets = [
  path.join(__dirname, '..', 'node_modules', '@distube', 'yt-dlp', 'dist', 'index.js'),
  path.join(__dirname, '..', 'node_modules', '@distube', 'yt-dlp', 'dist', 'index.mjs'),
];

let patchedAny = false;

for (const file of targets) {
  if (!fs.existsSync(file)) continue;

  let content = fs.readFileSync(file, 'utf8');
  const before = content;

  // Remove noCallHome flag
  content = content.replace(/\s*noCallHome:\s*true,?/g, '');

  // Check if our cookie path is already injected to prevent duplicates
  const cookieInjection = `cookies: process.env.YTDLP_COOKIES_PATH`;
  
  if (!content.includes(cookieInjection)) {
    // Inject the cookie path and android client args
    content = content.replace(
      /extractorArgs: \{\s*([^}]*)\s*\}/,
      `extractorArgs: { $1, youtube: 'player_client=android,web; player_skip=webpage,configs' }`
    );
    
    content = content.replace(
      /format: '[^']*'/,
      `format: 'ba/bestaudio/best'`
    );
    
    content = content.replace(
      /cookies: '[^']*'/,
      `cookies: process.env.YTDLP_COOKIES_PATH`
    );
  }

  // Only write if changed
  if (content !== before) {
    fs.writeFileSync(file, content, 'utf8');
    console.log(`[patch-yt-dlp] Patched ${path.relative(process.cwd(), file)}`);
    patchedAny = true;
  }
}

if (!patchedAny) {
  console.log('[patch-yt-dlp] Nothing to patch (already patched, or @distube/yt-dlp not installed yet).');
}
