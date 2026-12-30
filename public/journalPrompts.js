/**
 * Static offline bank of 60 journal prompts + non-mutating Fisher-Yates shuffle.
 */
export const JOURNAL_PROMPTS = Object.freeze([
  // Emotional Check-In & Moving Forward
  "What feeling from the last few days are you still carrying unresolved?",
  "What recent moment hit harder than you expected—and why?",
  '"No feeling is final." — Rainer Maria Rilke. What mood feels permanent right now that probably isn\'t?',
  "Where have you been running on frustration instead of actual clarity?",
  "What do you need to forgive yourself for before this week moves on?",
  "What drained your battery recently, and what quietly refilled it?",
  '"And now that you don\'t have to be perfect, you can be good." — John Steinbeck. Where can you lower the stakes and just move?',
  "If you stopped replaying one recent conversation or mistake, what energy would come back?",
  "What is one small, concrete step that turns a nagging worry into motion?",
  "What are you ready to leave behind from the last month?",

  // Future Focus & Direction
  "If the next 90 days had a single headline, what would you want it to be?",
  "What future version of your daily routine feels exciting rather than exhausting?",
  '"Life can only be understood backwards; but it must be lived forwards." — Søren Kierkegaard. What are you stepping into without full certainty?',
  "What bet on yourself will look obvious a year from now?",
  "If you could only push two things forward this season, which two earn the slot?",
  "What are you saying yes to right now that crowds out where you actually want to go?",
  '"The future is already here—it\'s just not evenly distributed." — William Gibson. What piece of your future life is already showing up in small ways?',
  "Imagine checking in with yourself six months from now. What do you hope you stopped putting off?",
  "What kind of problem do you actually want to be solving next year?",
  "What would your next chapter look like if it were built for curiosity instead of obligation?",

  // Systems, Signal & Noise
  "Where are you still tweaking the setup instead of doing the actual work?",
  "What recurring friction this week could you just delete?",
  '"A wealth of information creates a poverty of attention." — Herbert A. Simon. What is taxing your focus without paying back?',
  "Strip your week down to the essentials of a good day. What stays?",
  "What default habit are you running just because you never questioned it?",
  "Where are you over-engineering a problem to avoid the messy first step?",
  '"How we spend our days is, of course, how we spend our lives." — Annie Dillard. What did the last 48 hours say you care about?',
  "What did you recently cut out—and how does the empty space feel?",
  "What noise are you letting in out of sheer habit?",
  "Where would a simpler rule beat more willpower?",

  // Craft, Momentum & Transitions
  "What are you learning right now with no deadline and no audience?",
  "How is the gap between paying the bills and building your craft feeling this week?",
  "What felt intimidating six months ago that feels routine today?",
  "Which shelved idea keeps tapping you on the shoulder?",
  '"Not everything that is faced can be changed, but nothing can be changed until it is faced." — James Baldwin. What are you finally looking straight at?',
  "What past detour gave you an instinct you rely on now?",
  '"Do not seek to follow in the footsteps of the wise; seek what they sought." — Matsuo Bashō. Whose work do you respect, and what were they really chasing?',
  "Where are you still borrowing someone else's blueprint instead of trusting your own?",
  "What counts as real progress right now, even if nobody else can see it?",
  "What skill is starting to compound quietly in the background?",

  // Mind, Language & Blind Spots
  '"The first principle is that you must not fool yourself—and you are the easiest person to fool." — Richard Feynman. What convenient story are you buying right now?',
  "What label are you using for a situation that might be boxing it in?",
  '"The map is not the territory." — Alfred Korzybski. Where did reality just contradict your mental model?',
  "Pick a strong opinion you hold. What is the sharpest argument against it?",
  '"I write entirely to find out what I\'m thinking." — Joan Didion. What half-formed thought needs a few messy sentences to clear up?',
  "When did you last catch your own mind taking a shortcut?",
  "What concept finally clicked intuitively after refusing to make sense at first?",
  "What do you assume is closed off to you that you haven't tested in years?",
  '"My experience is what I agree to attend to." — William James. What have you been magnifying that deserves less airtime?',
  "What vague frustration in your head right now needs sharper words?",

  // Solitude, Play & Perspective
  "What thought only shows up late at night once the noise drops off?",
  "Where are you optimizing the fun out of something meant to be play?",
  '"It is not that we have a short time to live, but that we waste a lot of it." — Seneca. What genuinely recharges you versus merely numbing you?',
  "What small daily anchor quietly holds the rest of your day together?",
  '"Attention is the rarest and purest form of generosity." — Simone Weil. Who or what deserves more of yours this week?',
  "What story, show, or piece of art lingered long after it ended—and why?",
  '"What stands in the way becomes the way." — Marcus Aurelius. What current constraint is quietly forcing a better answer?',
  "What made you laugh—or genuinely relax—recently without trying?",
  "What deserves to stay unmeasured and unoptimized in your life?",
  "Write a three-sentence field report from today for yourself five years from now.",
]);

/**
 * Return a freshly randomized copy of prompts using Fisher-Yates shuffle.
 * Does not mutate the source array.
 * @param {readonly string[]} [prompts]
 * @returns {string[]}
 */
export function shufflePrompts(prompts = JOURNAL_PROMPTS) {
  const copy = [...prompts];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
