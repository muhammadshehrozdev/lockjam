# LockJam

**See the traffic jam your Postgres migration causes, before you run it.**

**Try it: [lockjam.vercel.app](https://lockjam.vercel.app)**

![Reads and writes queue in front of a closed barrier while an index is built. Below, the safer version keeps traffic moving.](src/app/opengraph-image.png)

A one-line database migration can take a website down. While Postgres changes a table it may lock it, and every
request that needs the table has to wait. On a small test database you never notice. On a table with millions of
rows and real traffic, the site stops.

LockJam simulates this in the browser. Paste a migration, set the size and traffic of your tables, and watch what
happens.

## Features

- **A clear answer** in one sentence, such as "Writes to orders stop for about 35 s"
- **An animation** in which requests queue like cars in front of a closed barrier
- **A safer version** of your migration, running next to yours on the same clock, ready to copy
- **A timeline** that explains every statement: which lock it takes, how long it runs, and who has to wait
- **Six examples**, share links, a phone layout and dark mode
- **Private**: everything runs in the browser and your SQL is never uploaded

## Run it on your computer

You need [Git](https://git-scm.com/downloads) and [Node.js](https://nodejs.org) 22 or newer.

**1. Clone the repository**

```bash
git clone https://github.com/muhammadshehrozdev/lockjam.git
```

**2. Go into the folder**

```bash
cd lockjam
```

**3. Install the packages**

```bash
npm install
```

**4. Start it**

```bash
npm run dev
```

Then open [http://localhost:3000](http://localhost:3000). No database, account or API key is needed.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Starts the site for development |
| `npm run build` | Builds the site for production |
| `npm start` | Serves the production build |
| `npm test` | Runs the engine tests |
| `npm run test:browser` | Runs the browser tests in Chromium, Firefox and WebKit (Safari), on desktop and iPhone sizes. Run `npm run build` and `npx playwright install` first |
| `npm run lint` | Checks the code style |
| `npm run typecheck` | Checks the types |

Some engine tests compare the simulator with a real Postgres 16 server. They are skipped unless `DATABASE_URL`
points to a server you can throw away.

## How it works

1. **Parse.** The real Postgres parser, compiled to WebAssembly, reads the SQL.
2. **Analyze.** For each statement, work out which tables it locks, how strongly, and whether it reads or rewrites them.
3. **Schedule.** Work out when each lock is requested, granted and released.
4. **Simulate.** Send steady traffic against those locks and count who waits and who times out.
5. **Rewrite.** Produce a safer version and run it through the same steps.

| Folder | Contents |
| --- | --- |
| `src/engine` | The parser, lock rules, simulation and rewrites. No React in here |
| `src/lib` | Animation, playback, share links and examples |
| `src/components` | The parts of the page |
| `src/app` | The page itself |
| `tests` | Engine, Postgres and browser tests |

## Good to know

- Times are estimates. They depend on your hardware, so the page shows a range.
- Replication lag, disk space and deadlocks are not simulated.
- SQL that LockJam does not understand is reported as not simulated, never as safe.

## Built with

Next.js, React, TypeScript, Tailwind CSS, CodeMirror, libpg-query, Vitest and Playwright

## Author

[Muhammad Shehroz](https://github.com/muhammadshehrozdev)
