/**
 * Curated emoji + kaomoji shortcode dictionary for :search: autocomplete.
 */
export const EMOJI_LIST = [
  // Expressive & requested favorites
  { code: 'shrug', glyph: '¯\\_(ツ)_/¯', tags: ['idk', 'whatever', 'kaomoji'] },
  { code: 'shrug_emoji', glyph: '🤷', tags: ['idk', 'shrug'] },
  { code: 'sigh', glyph: '😮‍💨', tags: ['tired', 'exhale', 'relief', 'phew'] },
  { code: 'yay', glyph: '🎉', tags: ['party', 'celebrate', 'hooray', 'woohoo'] },
  { code: 'tada', glyph: '🎉', tags: ['celebrate', 'yay'] },
  { code: 'tableflip', glyph: '(╯°□°)╯︵ ┻━┻', tags: ['rage', 'angry', 'kaomoji'] },
  { code: 'unflip', glyph: '┬─┬ノ( º _ ºノ)', tags: ['calm', 'kaomoji'] },
  { code: 'lenny', glyph: '( ͡° ͜ʖ ͡°)', tags: ['smirk', 'kaomoji'] },
  { code: 'disapprove', glyph: 'ಠ_ಠ', tags: ['stare', 'judge', 'kaomoji'] },
  { code: 'happy_kao', glyph: '(✿◠‿◠)', tags: ['cute', 'kaomoji'] },

  // Moods & reactions
  { code: 'smile', glyph: '😊', tags: ['happy', 'blush'] },
  { code: 'grin', glyph: '😄', tags: ['happy', 'laugh'] },
  { code: 'joy', glyph: '😂', tags: ['laugh', 'funny', 'tears'] },
  { code: 'rofl', glyph: '🤣', tags: ['laugh', 'funny'] },
  { code: 'wink', glyph: '😉', tags: ['flirt', 'playful'] },
  { code: 'relieved', glyph: '😌', tags: ['calm', 'peace'] },
  { code: 'thinking', glyph: '🤔', tags: ['hmm', 'wonder', 'ponder'] },
  { code: 'hmm', glyph: '🤔', tags: ['thinking'] },
  { code: 'melting', glyph: '🫠', tags: ['hot', 'overwhelmed', 'awkward'] },
  { code: 'grimace', glyph: '😬', tags: ['yikes', 'awkward'] },
  { code: 'yikes', glyph: '😬', tags: ['awkward'] },
  { code: 'sweat', glyph: '😅', tags: ['nervous', 'phew'] },
  { code: 'tired', glyph: '😴', tags: ['sleep', 'zzz', 'nap'] },
  { code: 'sleepy', glyph: '🥱', tags: ['yawn', 'tired'] },
  { code: 'sad', glyph: '😔', tags: ['down', 'pensive'] },
  { code: 'cry', glyph: '😢', tags: ['tear', 'sad'] },
  { code: 'sob', glyph: '😭', tags: ['crying', 'overwhelmed'] },
  { code: 'angry', glyph: '😠', tags: ['mad', 'frustrated'] },
  { code: 'rage', glyph: '😤', tags: ['steam', 'frustrated'] },
  { code: 'mindblown', glyph: '🤯', tags: ['wow', 'shocked'] },
  { code: 'cool', glyph: '😎', tags: ['sunglasses', 'chill'] },
  { code: 'nerd', glyph: '🤓', tags: ['study', 'code'] },
  { code: 'eyes', glyph: '👀', tags: ['look', 'watch'] },
  { code: 'salute', glyph: '🫡', tags: ['respect', 'roger'] },
  { code: 'pray', glyph: '🙏', tags: ['thanks', 'hope', 'grateful'] },
  { code: 'clap', glyph: '👏', tags: ['bravo', 'applause'] },
  { code: 'thumbsup', glyph: '👍', tags: ['ok', 'yes', 'good'] },
  { code: 'thumbsdown', glyph: '👎', tags: ['no', 'bad'] },
  { code: 'wave', glyph: '👋', tags: ['hi', 'hello', 'bye'] },
  { code: 'muscle', glyph: '💪', tags: ['gym', 'strong', 'workout'] },
  { code: 'brain', glyph: '🧠', tags: ['idea', 'think', 'smart'] },

  // Daily life, food & drink
  { code: 'coffee', glyph: '☕', tags: ['morning', 'caffeine', 'espresso'] },
  { code: 'tea', glyph: '🍵', tags: ['matcha', 'drink'] },
  { code: 'water', glyph: '💧', tags: ['hydrate'] },
  { code: 'beer', glyph: '🍺', tags: ['drink', 'pub'] },
  { code: 'wine', glyph: '🍷', tags: ['drink', 'dinner'] },
  { code: 'food', glyph: '🍽️', tags: ['meal', 'eat'] },
  { code: 'pizza', glyph: '🍕', tags: ['food'] },
  { code: 'ramen', glyph: '🍜', tags: ['noodles', 'food'] },
  { code: 'cook', glyph: '🍳', tags: ['breakfast', 'eggs'] },

  // Nature, time & weather
  { code: 'sun', glyph: '☀️', tags: ['sunny', 'morning', 'warm'] },
  { code: 'sunrise', glyph: '🌅', tags: ['morning', 'early'] },
  { code: 'sunset', glyph: '🌇', tags: ['evening', 'dusk'] },
  { code: 'moon', glyph: '🌙', tags: ['night', 'evening'] },
  { code: 'stars', glyph: '✨', tags: ['sparkle', 'magic'] },
  { code: 'sparkles', glyph: '✨', tags: ['magic', 'shine'] },
  { code: 'cloud', glyph: '☁️', tags: ['cloudy', 'weather'] },
  { code: 'rain', glyph: '🌧️', tags: ['rainy', 'weather'] },
  { code: 'storm', glyph: '⛈️', tags: ['thunder', 'weather'] },
  { code: 'plant', glyph: '🌱', tags: ['grow', 'nature'] },
  { code: 'tree', glyph: '🌿', tags: ['leaf', 'nature'] },
  { code: 'fire', glyph: '🔥', tags: ['lit', 'hot', 'streak'] },

  // Work, hobbies & symbols
  { code: 'laptop', glyph: '💻', tags: ['code', 'work', 'dev'] },
  { code: 'book', glyph: '📖', tags: ['read', 'study'] },
  { code: 'write', glyph: '✍️', tags: ['journal', 'note'] },
  { code: 'music', glyph: '🎵', tags: ['song', 'listen'] },
  { code: 'headphones', glyph: '🎧', tags: ['focus', 'music'] },
  { code: 'run', glyph: '🏃', tags: ['exercise', 'jog'] },
  { code: 'walk', glyph: '🚶', tags: ['stroll', 'outside'] },
  { code: 'bike', glyph: '🚲', tags: ['cycle', 'ride'] },
  { code: 'idea', glyph: '💡', tags: ['bulb', 'thought'] },
  { code: 'check', glyph: '✅', tags: ['done', 'yes'] },
  { code: 'cross', glyph: '❌', tags: ['no', 'cancel'] },
  { code: 'warn', glyph: '⚠️', tags: ['alert', 'careful'] },
  { code: 'pin', glyph: '📌', tags: ['remember', 'note'] },
  { code: 'heart', glyph: '❤️', tags: ['love', 'like'] },
  { code: 'star', glyph: '⭐', tags: ['favorite', 'highlight'] },
  { code: 'rocket', glyph: '🚀', tags: ['launch', 'ship'] },
  { code: 'target', glyph: '🎯', tags: ['goal', 'focus'] },
  { code: 'clock', glyph: '🕒', tags: ['time'] },
  { code: 'money', glyph: '💸', tags: ['spend', 'budget'] },
  { code: 'dog', glyph: '🐶', tags: ['pet', 'puppy'] },
  { code: 'cat', glyph: '🐱', tags: ['pet', 'kitty'] },
];

/**
 * Search emojis by shortcode prefix, substring, or tag.
 * @param {string} query - text after ':'
 * @param {number} [limit=7]
 */
export function searchEmojis(query, limit = 7) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return EMOJI_LIST.slice(0, limit);

  const scored = [];
  for (const item of EMOJI_LIST) {
    let score = 0;
    if (item.code === q) score = 100;
    else if (item.code.startsWith(q)) score = 80;
    else if (item.code.includes(q)) score = 50;
    else if (item.tags.some((t) => t.startsWith(q))) score = 40;
    else if (item.tags.some((t) => t.includes(q))) score = 20;

    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.code.localeCompare(b.item.code));
  return scored.slice(0, limit).map((s) => s.item);
}
