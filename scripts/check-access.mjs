// Proves the access rules on the live project, one PASS or FAIL line per check.
//   VITE_SUPABASE_URL=... VITE_SUPABASE_KEY=... node scripts/check-access.mjs [--spec]
// --spec also drafts one real lab, which costs a little money.
// Each run leaves two anonymous users behind. It never prints keys or tokens.
import { createClient } from "@supabase/supabase-js";

const url = process.env.VITE_SUPABASE_URL, key = process.env.VITE_SUPABASE_KEY;
if (!url || !key) stop("Set VITE_SUPABASE_URL and VITE_SUPABASE_KEY first.");
if (isServerKey(key)) stop("VITE_SUPABASE_KEY is a server key, which skips every access rule. Use the publishable key.");

const ZERO = "00000000-0000-0000-0000-000000000000";
const DENIED = "42501"; // Postgres: insufficient privilege, or a row refused by row level security
const client = () => createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });

let failed = 0, total = 0;
// A check returns nothing when it passes and throws the reason when it fails.
async function check(name, fn) {
  total++;
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
}
const need = (ok, why) => { if (!ok) throw new Error(why); };
const say = (error) => `${error.code || error.status || "no code"} ${error.message}`;

// The rows are invalid on purpose (text too short, or no such run). Postgres applies row level security before
// those constraints, so a constraint error means the access rules let the write through, yet nothing is stored.
// Rows are not requested back: that would also apply the read policy, whose refusal could hide a broken write policy.
async function insertRefused(db, table, row) {
  const { error } = await db.from(table).insert(row);
  need(error, "the insert was accepted");
  need(error.code === DENIED, `expected a permission error, got ${say(error)}`);
}

// The all-zero id matches no run, so zero rows would look the same with a broken policy. Only a permission error is proof.
function changeRefused({ data, error }) {
  if (error) return need(error.code === DENIED, `expected a permission error, got ${say(error)}`);
  need(!data?.length, `${data?.length} rows were changed`);
  throw new Error("no permission error, 0 rows matched; this role holds the table privilege, so revoke it");
}

// The message matters: a function that did run could still fail inside with 42501 on a table.
async function callRefused(db, fn, args) {
  const { error } = await db.rpc(fn, args);
  need(error, "the call was accepted");
  need(error.code === DENIED && /permission denied for function/i.test(error.message), `expected permission denied for the function, got ${say(error)}`);
}

async function myLabs(db) {
  const { data, error } = await db.from("my_labs").select("user_id, run_id");
  need(!error, error && say(error));
  return data;
}

const node = { run_id: ZERO, role: "director", title: "Access check" };
const paper = { run_id: ZERO, key: "access-check", title: "Access check", url: "https://example.com", source: "access-check" };

// 1. No session
const visitor = client();
await check("signed out: can read runs", async () => {
  const { data, error } = await visitor.from("runs").select("id").limit(1);
  need(!error, error && say(error));
  need(data.length, "no rows came back, so reading is blocked or there are no runs yet");
});
const visitorSeesNoLabs = async () => {
  const { data, error } = await visitor.from("my_labs").select("run_id").limit(1);
  if (error) return need(error.code === DENIED, `expected no rows or a permission error, got ${say(error)}`);
  need(!data.length, "rows came back");
};
await check("signed out: sees nothing in my_labs", visitorSeesNoLabs);
await check("signed out: cannot insert into runs", () => insertRefused(visitor, "runs", { question: "x" }));
await check("signed out: cannot insert into nodes", () => insertRefused(visitor, "nodes", node));
await check("signed out: cannot insert into papers", () => insertRefused(visitor, "papers", paper));
await check("signed out: cannot insert into my_labs", () => insertRefused(visitor, "my_labs", { user_id: ZERO, run_id: ZERO }));

// 2. Two visitors
const A = { name: "A", db: client() }, B = { name: "B", db: client() };
for (const v of [A, B]) await check(`${v.name}: can sign in anonymously`, async () => {
  const { data, error } = await v.db.auth.signInAnonymously();
  need(!error, error && say(error));
  need(data.session && data.user?.id, "no session came back");
  v.id = data.user.id;
});
// Without a session a client acts as signed out, which would make the checks below pass for the wrong reason.
const signedIn = (...vs) => need(vs.every((v) => v.id), "skipped, sign-in failed");
await check("A and B have different ids", () => { signedIn(A, B); need(A.id !== B.id, "the ids are the same"); });

// 3. A cannot write
await check("A: cannot insert a my_labs row for itself", () => { signedIn(A); return insertRefused(A.db, "my_labs", { user_id: A.id, run_id: ZERO }); });
await check("A: cannot insert a my_labs row for B", () => { signedIn(A, B); return insertRefused(A.db, "my_labs", { user_id: B.id, run_id: ZERO }); });
await check("A: cannot update runs", async () => { signedIn(A); changeRefused(await A.db.from("runs").update({ round: 1 }).eq("id", ZERO).select("id")); });
await check("A: cannot delete runs", async () => { signedIn(A); changeRefused(await A.db.from("runs").delete().eq("id", ZERO).select("id")); });

// 4. Private functions
const calls = {
  open_lab: { rid: ZERO },
  claim_node: { nid: ZERO },
  take_call: { k: "access-check", ceiling: 0 },
  add_tokens: { rid: ZERO, n: 0 },
  launch_run: { q: "x", cycles: 1 }, // too short to be stored
};
for (const v of [A, B]) for (const [fn, args] of Object.entries(calls))
  await check(`${v.name}: cannot call ${fn}`, () => { signedIn(v); return callRefused(v.db, fn, args); });

// 5. A real draft, owned by A alone
if (process.argv.includes("--spec")) {
  let runId;
  await check("A: can draft a lab", async () => {
    signedIn(A, B); // do not spend money if ownership cannot be checked
    const { data, error } = await A.db.functions.invoke("dig", {
      body: { action: "spec", area: "Sourdough", turns: [{ q: "Which side?", a: "Why starters smell different" }] },
    });
    if (error) {
      const body = await error.context?.json?.().catch(() => null);
      throw new Error(`${error.context?.status ?? ""} ${body?.error ?? error.message}`.trim());
    }
    need(data?.run_id, "no run_id came back");
    runId = data.run_id;
  });
  const drafted = () => need(runId, "skipped, no lab was drafted");
  await check("A: sees exactly that lab in my_labs", async () => {
    drafted();
    const rows = await myLabs(A.db);
    need(rows.length === 1, `expected 1 row, got ${rows.length}`);
    need(rows[0].run_id === runId && rows[0].user_id === A.id, "the row is for another lab or user");
  });
  await check("B: sees nothing in my_labs", async () => {
    drafted();
    const rows = await myLabs(B.db);
    need(!rows.length, `expected 0 rows, got ${rows.length}`);
  });
  await check("signed out: still sees nothing in my_labs", () => { drafted(); return visitorSeesNoLabs(); });
} else console.log("The draft-a-lab checks were not run. Add --spec to include them (costs a little).");

console.log(`${total - failed} of ${total} checks passed.`);
process.exitCode = failed ? 1 : 0;

function stop(message) { console.error(message); process.exit(1); }
function isServerKey(k) {
  if (k.startsWith("sb_secret_")) return true;
  try { return JSON.parse(Buffer.from(k.split(".")[1], "base64url").toString()).role === "service_role"; } catch { return false; }
}
