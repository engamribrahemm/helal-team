import { DurableObject } from "cloudflare:workers";
import { FILE_NAMES, GitHubError, GitHubStore } from "./github.js";
import {
  EDIT_ANY_TASK_NAMES, SOCIAL_NAMES, activePeople, applyChanges, contextFor, everyone, refuseWholeFile, viewFor,
} from "./rules.js";

const COOKIE = "__Host-helal";
const SESSION_DAYS = 30;
const MAX_BODY = 4 * 1024 * 1024;
const ROW_FILES = ["tasks", "reports", "attendance"];
const WHOLE_FILES = ["team", "hr"];
const MINUTE = 60000;

class Refused extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/** One instance runs the whole board, so saves happen one at a time and never overwrite each other. */
export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.github = new GitHubStore(env);
    this.saving = Promise.resolve();
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS passwords (person TEXT PRIMARY KEY, hash TEXT NOT NULL, set_at INTEGER NOT NULL, set_by TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, person TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS failures (key TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL);
    `);
    // Mixed into every password hash and kept only here, so a leaked hash is useless on its own.
    this.sql.exec("INSERT OR IGNORE INTO settings VALUES ('pepper', ?)", hex(crypto.getRandomValues(new Uint8Array(32))));
  }

  async fetch(request) {
    const url = new URL(request.url);
    try {
      return await this.route(request, url);
    } catch (err) {
      if (err instanceof Refused) return json({ message: err.message, ...err.extra }, err.status);
      if (err instanceof GitHubError) return json({ message: err.message }, err.status);
      console.error(err);
      return json({ message: "The Helal server had a problem. Try again." }, 500);
    }
  }

  async route(request, url) {
    const route = `${request.method} ${url.pathname}`;
    if (route === "GET /api/roster") return this.roster();
    if (request.method !== "POST") throw new Refused(404, "Not found.");
    // Browsers always send Origin on these requests, so another site cannot act for a signed-in person.
    if (request.headers.get("Origin") !== url.origin) throw new Refused(403, "Open the board from its own link.");
    const body = await readJson(request);
    const ip = request.headers.get("CF-Connecting-IP") || "local";
    if (route === "POST /api/login") return this.login(body, ip);
    if (route === "POST /api/setup") return this.setup(body, ip);
    if (route === "POST /api/logout") return this.logout(request);
    const me = await this.signedIn(request);
    if (route === "POST /api/board") return this.board(me, body);
    if (route === "POST /api/save") return this.save(request, body);
    if (route === "POST /api/password") return this.setPassword(me, body);
    throw new Refused(404, "Not found.");
  }

  /* ---------- Sign-in ---------- */

  async roster() {
    const team = (await this.github.load()).get("team").data;
    return json({
      people: activePeople(team).map(({ id, name }) => ({ id, name })),
      needs_setup: !this.hasPassword(team.owner.id),
    });
  }

  async login({ id, proof }, ip) {
    const keys = [[`login:${ip}:${id}`, 8, 15], [`ip:${ip}`, 40, 15], [`person:${id}`, 100, 60]];
    this.checkFailures(keys);
    const team = (await this.github.load()).get("team").data;
    const person = activePeople(team).find((p) => p.id === id);
    if (!person || !(await this.passwordMatches(person.id, proof))) {
      this.addFailure(keys);
      throw new Refused(401, "Wrong password for this name.");
    }
    this.sql.exec("DELETE FROM failures WHERE key = ?", keys[0][0]);
    return this.startSession(person.id);
  }

  /** First sign-in, and the way back in if the owner loses the password. Needs the code saved in Cloudflare. */
  async setup({ code, proof }, ip) {
    const expected = this.env.SETUP_CODE || "";
    if (expected.length < 12) throw new Refused(403, "Add a SETUP_CODE of at least 12 characters in Cloudflare first.");
    const keys = [[`setup:${ip}`, 5, 15], ["setup", 30, 60]];
    this.checkFailures(keys);
    const key = await hmacKey(this.pepper());
    const good = await crypto.subtle.sign("HMAC", key, encode(expected));
    if (!(await crypto.subtle.verify("HMAC", key, good, encode(String(code || ""))))) {
      this.addFailure(keys);
      throw new Refused(401, "That setup code is not right.");
    }
    const team = (await this.github.load()).get("team").data;
    await this.storePassword(team.owner.id, proof, "setup code");
    return this.startSession(team.owner.id);
  }

  async startSession(person) {
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    const now = Date.now();
    this.sql.exec("DELETE FROM sessions WHERE expires < ?", now);
    this.sql.exec("INSERT INTO sessions VALUES (?, ?, ?)", await sha256(token), person, now + SESSION_DAYS * 86400000);
    return json({ ok: true }, 200, { "Set-Cookie": cookie(token, SESSION_DAYS * 86400) });
  }

  async logout(request) {
    const token = readCookie(request);
    if (token) this.sql.exec("DELETE FROM sessions WHERE token = ?", await sha256(token));
    return json({ ok: true }, 200, { "Set-Cookie": cookie("", 0) });
  }

  async signedIn(request) {
    const token = readCookie(request);
    const row = token && this.sql.exec("SELECT person FROM sessions WHERE token = ? AND expires > ?", await sha256(token), Date.now()).toArray()[0];
    const me = row && contextFor((await this.github.load()).get("team").data, row.person);
    if (!me) throw new Refused(401, "Please sign in again.");
    return me;
  }

  async setPassword(me, { id, proof }) {
    if (!me.admin) throw new Refused(403, "Only admins can set passwords.");
    const team = (await this.github.load()).get("team").data;
    if (!everyone(team).some((p) => p.id === id)) throw new Refused(404, "That person is not on the team yet.");
    await this.storePassword(id, proof, me.id);
    // A new password signs that person out everywhere, except an admin changing their own.
    if (id !== me.id) this.sql.exec("DELETE FROM sessions WHERE person = ?", id);
    return json({ ok: true });
  }

  pepper() {
    return this.sql.exec("SELECT value FROM settings WHERE key = 'pepper'").one().value;
  }

  hasPassword(person) {
    return this.sql.exec("SELECT 1 FROM passwords WHERE person = ?", person).toArray().length > 0;
  }

  async storePassword(person, proof, by) {
    if (!isProof(proof)) throw new Refused(400, "That password could not be read.");
    const hash = hex(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(this.pepper()), encode(proof))));
    this.sql.exec("INSERT OR REPLACE INTO passwords VALUES (?, ?, ?, ?)", person, hash, Date.now(), by);
  }

  async passwordMatches(person, proof) {
    const row = this.sql.exec("SELECT hash FROM passwords WHERE person = ?", person).toArray()[0];
    if (!row || !isProof(proof)) return false;
    return crypto.subtle.verify("HMAC", await hmacKey(this.pepper()), unhex(row.hash), encode(proof));
  }

  checkFailures(keys) {
    for (const [key, limit] of keys) {
      const row = this.sql.exec("SELECT count, until FROM failures WHERE key = ?", key).toArray()[0];
      if (row && row.until > Date.now() && row.count >= limit) {
        const minutes = Math.ceil((row.until - Date.now()) / MINUTE);
        throw new Refused(429, `Too many wrong tries. Wait ${minutes} minute${minutes === 1 ? "" : "s"}, then try again.`);
      }
    }
  }

  addFailure(keys) {
    const now = Date.now();
    this.sql.exec("DELETE FROM failures WHERE until < ?", now);
    for (const [key, , minutes] of keys) {
      this.sql.exec(
        "INSERT INTO failures VALUES (?, 1, ?) ON CONFLICT (key) DO UPDATE SET count = count + 1",
        key, now + minutes * MINUTE,
      );
    }
  }

  /* ---------- Data ---------- */

  async board(me, { have = {} }) {
    const files = await this.github.load();
    const changed = {};
    for (const name of FILE_NAMES) {
      const { sha, data } = files.get(name);
      if (have?.[name] !== version(sha, me)) changed[name] = { sha: version(sha, me), data: viewFor(name, data, me) };
    }
    return json({
      me: { id: me.id, name: me.name, role: me.admin ? "admin" : "member" },
      rules: { social: SOCIAL_NAMES, edit_any: EDIT_ANY_TASK_NAMES },
      key_days_left: me.admin ? this.github.keyDaysLeft() : null,
      files: changed,
    });
  }

  save(request, body) {
    const run = this.saving.then(() => this.saveNow(request, body));
    this.saving = run.catch(() => {});
    return run;
  }

  async saveNow(request, { file, changes, data, sha, message }) {
    const whole = WHOLE_FILES.includes(file);
    if (!whole && !(ROW_FILES.includes(file) && Array.isArray(changes))) throw new Refused(400, "The server cannot save that.");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const files = await this.github.load({ fresh: attempt > 0 });
      // Checked again here: access can change while a save waits its turn.
      const me = await this.signedIn(request);
      const current = files.get(file);
      let next;
      let denied = [];
      if (whole) {
        const reason = refuseWholeFile(file, current.data, data, me);
        if (reason) throw new Refused(me.admin ? 400 : 403, reason);
        if (sha !== version(current.sha, me)) {
          throw new Refused(409, "Someone else saved first.", { sha: version(current.sha, me), data: current.data });
        }
        next = data;
      } else {
        const result = applyChanges(file, current.data, changes, me);
        denied = result.denied;
        if (!result.changed) return this.saved(file, me, denied);
        next = result.data;
      }
      if (await this.github.save(file, next, commitMessage(message, me))) {
        if (file === "team") this.dropFormerPeople(next);
        const now = file === "team" ? contextFor(next, me.id) : me;
        return this.saved(file, now || me, denied);
      }
    }
    throw new Refused(503, "Someone else is changing the same file on GitHub. Try again in a minute.");
  }

  saved(file, me, denied) {
    const { sha, data } = this.github.files.get(file);
    return json({ sha: version(sha, me), data: viewFor(file, data, me), denied });
  }

  dropFormerPeople(team) {
    const active = new Set(activePeople(team).map((p) => p.id));
    const known = new Set(everyone(team).map((p) => p.id));
    for (const { person } of this.sql.exec("SELECT DISTINCT person FROM sessions").toArray()) {
      if (!active.has(person)) this.sql.exec("DELETE FROM sessions WHERE person = ?", person);
    }
    for (const { person } of this.sql.exec("SELECT person FROM passwords").toArray()) {
      if (!known.has(person)) this.sql.exec("DELETE FROM passwords WHERE person = ?", person);
    }
  }
}

/** What a person receives depends on their access, so a change of access must also count as a new version. */
function version(sha, me) {
  return `${sha}.${me.admin ? "a" : me.social ? "s" : `m${me.manages.join(",")}`}`;
}

function commitMessage(message, me) {
  const text = String(message || "board: save").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 160);
  return `${text}\n\nSaved by ${me.name} through the Helal server.`;
}

async function readJson(request) {
  if (!(request.headers.get("Content-Type") || "").startsWith("application/json")) throw new Refused(415, "Send JSON.");
  const text = await request.text();
  if (text.length > MAX_BODY) throw new Refused(413, "That save is too large.");
  try {
    const body = JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {}
  throw new Refused(400, "Send valid JSON.");
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers },
  });
}

const cookie = (token, seconds) => `${COOKIE}=${token}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Strict`;
const readCookie = (request) => (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|; )${COOKIE}=([0-9a-f]{64})`))?.[1] || "";
const isProof = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const encode = (text) => new TextEncoder().encode(text);
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));
const sha256 = async (text) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encode(text))));
const hmacKey = (secret) => crypto.subtle.importKey("raw", encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
