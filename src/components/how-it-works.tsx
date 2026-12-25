const REPOSITORY = process.env.NEXT_PUBLIC_REPOSITORY_URL;

const PARTS = [
  {
    title: "Every statement takes a lock",
    text: "Postgres has eight kinds of table lock. Some let traffic through, some stop writes, and the strongest stops everything. LockJam reads your SQL with the real Postgres parser and works out which lock each statement needs and what Postgres does while holding it.",
  },
  {
    title: "Waiting for a lock is what hurts",
    text: "A change that takes 20 milliseconds still has to wait for queries that are already running. Every request that arrives after it lines up behind it. That is how a one-line change next to a slow report stops a website.",
  },
  {
    title: "Then the connections run out",
    text: "Each waiting request keeps a database connection. When they are all taken, pages that never touch the locked table stop as well.",
  },
];

const ASSUMPTIONS = [
  "Times are estimates for a mid-size cloud database. The range next to the result runs from fast local disks to slow network disks.",
  "Requests give up after 30 seconds.",
  "The slowest query is assumed to be reading every table the migration touches when it starts.",
  "A migration that hits lock_timeout is run again 10 seconds later.",
  "Requests that queued up are answered at once when the lock is released. A real server needs a moment to catch up.",
  "Replication lag, disk space and deadlocks are not simulated.",
];

export function HowItWorks() {
  return (
    <footer id="how-it-works" className="bg-sign text-[#17181a]">
      <div className="gutter py-12">
        <h2 className="text-3xl font-black tracking-tight">How it works</h2>
        <div className="mt-5 grid gap-8 md:grid-cols-3">
          {PARTS.map((part) => (
            <div key={part.title}>
              <h3 className="text-xl font-extrabold leading-tight">{part.title}</h3>
              <p className="mt-2 leading-relaxed">{part.text}</p>
            </div>
          ))}
        </div>
        <h3 className="mt-10 text-xl font-extrabold">What it assumes</h3>
        <ul className="mt-3 list-disc gap-x-10 space-y-2 pl-5 md:columns-2">
          {ASSUMPTIONS.map((item) => (
            <li key={item} className="break-inside-avoid">
              {item}
            </li>
          ))}
        </ul>
        <p className="mt-8 max-w-[75ch] font-semibold">
          The locks, table scans and rewrites it claims are tested against a real Postgres 16 server, and so is the safer
          SQL. Try any migration on a copy of your data before you run it for real.
          {REPOSITORY && (
            <>
              {" "}
              <a href={REPOSITORY} className="underline underline-offset-4">
                Read the code
              </a>
            </>
          )}
        </p>
      </div>
    </footer>
  );
}
