// Feed accuracy report: runs the simulated viewers in test/sim/feedSim.js through the real feed
// path once per ranker and prints how often each shows viewers what they actually love.
//   npm run eval:ranking                 (both rankers, 3 seeds)
//   npm run eval:ranking -- --seeds 5 --engine reels
//   npm run eval:ranking -- --engine reels --set weights.humor=0 --set eventValue.laugh=0   (try a knob)
process.env.AXOL_DB_PATH = ":memory:";
process.env.AXOL_DISABLE_AI = "1";
delete process.env.YOUTUBE_API_KEY;
delete process.env.APIFY_TOKEN;
delete process.env.DISCOVERY_PROVIDER_URL;

const { simulate, summarize } = await import("../test/sim/feedSim.js");
const { RANKING } = await import("../src/rankingConfig.js");
// --set path.to.knob=value overrides one rankingConfig.js value for this run.
process.argv.forEach((a, i) => {
  if (a !== "--set") return;
  const [path, value] = process.argv[i + 1].split("=");
  const keys = path.split(".");
  const obj = keys.slice(0, -1).reduce((o, k) => o[k], RANKING);
  if (!(keys.at(-1) in obj)) throw new Error(`no ranking knob ${path}`);
  obj[keys.at(-1)] = Number(value);
});
const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const seeds = Number(arg("seeds", 3));
const engines = arg("engine", "classic,reels").split(",");
const sessions = Number(arg("sessions", 12));
const ranges = [[0, 2], [2, 6], [6, sessions]];
const pct = (x) => `${Math.round(x * 100)}%`.padStart(4);

const all = {};
for (const engine of engines) {
  const results = [];
  for (let s = 0; s < seeds; s++) results.push(...await simulate({ engine, sessions, seed: 100 + s, catalogSeed: 1 + s }));
  all[engine] = summarize(results, ranges);
}

const head = ranges.map(([a, b]) => `visits ${a + 1}-${b}`.padEnd(26)).join("");
console.log(`\nLoved = share of clips the viewer truly loves (ceiling in brackets). Disliked = share they dislike.\n`);
for (const persona of Object.keys(all[engines[0]])) {
  console.log(persona);
  console.log(`  ${"".padEnd(8)}${head}`);
  for (const engine of engines) {
    const row = all[engine][persona].map((b) => `${pct(b.hit)} (${pct(b.oracle)}) ${pct(b.miss)} w${pct(b.watch)}`.padEnd(26)).join("");
    console.log(`  ${engine.padEnd(8)}${row}`);
  }
}
console.log(`\ncolumns: loved (ceiling) disliked, w = mean watch completion`);
if (process.argv.includes("--json")) console.log(JSON.stringify(all, null, 1));
