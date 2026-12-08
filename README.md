# Agora

![Agora](assets/banner.png)

A daily Reddit game where yesterday's players write today's puzzle.

Each day the subreddit answers one short question, for example "Name something you always forget at home". At the daily rollover the answers are grouped (case, plurals, typos, synonyms) and the eight most common groups become the next day's board. The next day everyone tries to guess those top answers before three strikes. The same post shows today's board and collects answers for tomorrow, so one post a day carries the whole loop.

Built on Devvit Web for Reddit's Game of the Day hackathon.

## How a day works

1. **Answer.** Each player sends one short answer (up to 30 characters) to today's question. Answers pass a profanity and personal-data filter, and moderators can review groups before the board is built.
2. **Rollover (00:00 UTC).** Answers are normalised and grouped by a deterministic string pipeline (normalisation, edit distance, a synonym table). The top groups become the board. Days with too few answers fall back to a seeded board that is labelled as seeded.
3. **Guess.** Players guess the board's answers. Each tile is worth its share of the crowd, and three wrong guesses end the game. Results, streaks and leaderboards update right away.

## Main features

- The core loop: answer today, guess tomorrow, streaks, daily, weekly and all-time leaderboards, spoiler-free share text.
- Seeded content: 90 hand-written questions with seed boards, plus dated holiday questions, so a new subreddit has three months of content before any repeat.
- Practice from past boards: archive, Time attack, Higher or lower, Reverse Agora, Rank order and Survival. Practice never affects leaderboards or streaks.
- Community: duels, friends, shout-outs, crowd favourites, community-written questions, a pinned daily results comment and a weekly recap post.
- Moderation: answer review and merge, tile removal, custom blocklist, filter tester, player lookup, account-age gate, bans, an audit log of mod actions, a health panel, CSV export, game pause, prompt bank and feature switches.
- Accessibility: keyboard play and shortcuts, screen reader announcements, colour-blind palette, high contrast, reduced motion, text size, Classic mode that hides every extra.

The main screen shows only the game: the board, tomorrow's question and the leaderboard. Everything else lives in the **Menu**, grouped by topic, with search and favourites.

## Development

Requires Node 24 or newer.

```sh
npm install
npm test          # type check, unit tests, production build
npm run playtest  # build and run on your test subreddit (needs devvit login)
npm run upload    # build and upload a new app version
```

Source layout:

- `src/client/`: the web view (board, answer box, results) and client feature modules in `src/client/features/`.
- `src/server/`: endpoints, Redis storage, moderation and server feature modules in `src/server/features/`.
- `src/cluster/`: answer normalisation, grouping and guess matching.
- `src/schedule/rollover.ts`: the daily rollover job.
- `src/shared/`: the client and server contract.
- `config/`: seed questions, holiday questions and limits.
- `test/`: unit and end-to-end tests run against in-memory Redis and Reddit mocks.

Features register through hooks (`src/server/hooks.ts`, `src/client/features/registry.ts`). A failing or slow feature is logged and skipped, so it cannot break the core game.

## Data and privacy

Per-player data expires after 30 days. Shares shown to players come from real submitted answers, and seeded boards are always labelled. Players can see and download what is stored about them from **My data**.

## License

BSD-3-Clause. See [LICENSE](LICENSE).
