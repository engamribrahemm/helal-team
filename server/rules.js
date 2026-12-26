// Who may see and change what. The board hides buttons with the same rules, but this file is what enforces them.
import "../web/rows.js";

const Rows = globalThis.HelalRows;

// Social can add and assign tasks, open Review, and mark tasks Done.
export const SOCIAL_NAMES = ["Mariam", "Judi", "Gehad Helal", "Nouran"];
// Can edit and remove any task, whoever created it.
export const EDIT_ANY_TASK_NAMES = ["Nouran"];

const STATUSES = ["To do", "In progress", "Review", "Revisions", "Done"];
// Fields a status move touches. Every other task field is part of the brief.
const STATUS_FIELDS = new Set([
  "status", "revisions", "revision_log", "delay_reason", "delay_notified", "delay_days",
  "time_log", "progress_started_at", "first_progress_at", "progress_hours",
  "review_at", "first_review_at", "delivered_on", "start_on",
  "done_at", "done_on", "done_month", "done_by",
]);
const STAMP_FIELDS = new Set(["updated_at", "updated_by"]);
const ID = /^[\w-]{3,160}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;

export const same = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
const has = (list, name) => (list || []).some((n) => same(n, name));
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const time = (value) => Date.parse(value || 0) || 0;
const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const badLink = (url) => !!url && !/^https?:\/\//i.test(String(url));

export const everyone = (team) => [team?.owner, ...(team?.people || [])].filter((p) => p?.id && p.name);
export const activePeople = (team) => everyone(team).filter((p) => p.active !== false);

/** The signed-in person, or null when they are no longer active. */
export function contextFor(team, id) {
  const person = activePeople(team).find((p) => p.id === id);
  if (!person) return null;
  const manages = Array.isArray(person.manages) ? person.manages.filter(Boolean) : [];
  return {
    id,
    name: person.name,
    admin: person.access === "admin",
    social: has(SOCIAL_NAMES, person.name),
    editAny: has(EDIT_ANY_TASK_NAMES, person.name),
    manages,
    lead: manages.length > 0,
    team,
  };
}

const canAssign = (me) => me.admin || me.social || me.lead;

function canSeeTask(task, me) {
  if (me.admin || same(task.who, me.name) || has(me.manages, task.who) || same(task.created_by, me.name)) return true;
  if (!me.social) return false;
  if (task.status === "Review" || task.status === "Revisions") return true;
  return has(SOCIAL_NAMES, task.created_by) && activePeople(me.team).some((p) => same(p.name, task.created_by));
}

function canMoveTask(task, me) {
  return me.admin || same(task.who, me.name) || has(me.manages, task.who) || (me.social && canSeeTask(task, me));
}

function canMarkDone(task, me) {
  if (me.admin || me.social) return canSeeTask(task, me);
  return me.lead && (has(me.manages, task.who) || same(task.created_by, me.name));
}

function canEditBrief(task, me) {
  if (me.editAny) return true;
  return task.created_by ? same(task.created_by, me.name) : me.admin;
}

function canRemoveTask(task, me) {
  return me.admin || me.editAny || (canAssign(me) && same(task.created_by, me.name));
}

/* ---------- What each person receives ---------- */

export function viewFor(file, data, me) {
  if (me.admin) return data;
  if (file === "team") {
    const { people = [], ...rest } = data;
    return { ...rest, people: people.map(({ email, ...person }) => person) };
  }
  if (file === "hr") return ownHr(data, me.name);
  if (file === "tasks") {
    const months = Object.fromEntries(Object.entries(data.months || {}).map(([ym, { hr, ...row }]) => [ym, row]));
    return { ...data, months };
  }
  if (file === "reports" && !me.social) {
    return { ...data, reports: (data.reports || []).filter((r) => same(r.who, me.name) || has(me.manages, r.who)) };
  }
  return data;
}

function ownHr(hr, name) {
  const mine = (list) => (list || []).filter((row) => same(row.who, name));
  const mineOnly = (map) => Object.fromEntries(Object.entries(map || {}).filter(([key]) => same(key, name)));
  const pay = hr.payroll || {};
  const manual = mine(pay.manual);
  const manualIds = new Set(manual.map((row) => row.id));
  return {
    note: hr.note,
    reset_at: hr.reset_at,
    weights: hr.weights,
    work: hr.work,
    reviews: mine(hr.reviews),
    attitude: mine(hr.attitude),
    warnings: mine(hr.warnings),
    rewards: mine(hr.rewards),
    payroll: {
      base: mineOnly(pay.base),
      interns: (pay.interns || []).filter((n) => same(n, name)),
      scheduled_days: mineOnly(pay.scheduled_days),
      manual,
      // Late-task waivers name a task, not a person or an amount.
      waived: (pay.waived || []).filter((id) =>
        id.startsWith("auto-late-task-") || id.startsWith(`auto-report-${name}-`) || id.startsWith(`auto-schedule-${name}-`) || manualIds.has(id)),
      archived: {},
      sheet: null,
    },
    months: {},
  };
}

/* ---------- Row changes: tasks, reports, attendance ---------- */

/** Applies the changes this person may make. Anything refused is listed in `denied`. */
export function applyChanges(file, data, changes, me, now = new Date()) {
  const rows = Rows[file].read(data);
  const result = { denied: [], changed: false };
  const deny = (key, message) => result.denied.push({ key, message });
  const apply = { tasks: taskChange, reports: reportChange, attendance: attendanceChange }[file];
  for (const change of changes) {
    if (!isObject(change) || typeof change.key !== "string") continue;
    if (apply(rows, change, me, deny, now)) result.changed = true;
  }
  result.data = result.changed ? Rows[file].write(data, rows) : data;
  return result;
}

function taskChange(rows, change, me, deny, now) {
  const { key } = change;
  const id = key.slice(key.indexOf("/") + 1);
  if (key.startsWith("month/")) return monthChange(rows, key, id, change.set, me);
  if (key.startsWith("removed/")) {
    const task = rows.get(`task/${id}`);
    if (!task || rows.has(key)) return false;
    if (!canRemoveTask(task, me)) {
      deny(key, `You cannot remove “${task.title}”.`);
      return false;
    }
    rows.set(key, true);
    return true;
  }
  if (!key.startsWith("task/") || !ID.test(id) || !isObject(change.set)) return false;
  if (rows.has(`removed/${id}`)) return false;
  const current = rows.get(key);
  return current ? editTask(rows, key, current, change, me, deny, now) : addTask(rows, key, id, change.set, me, deny, now);
}

function addTask(rows, key, id, set, me, deny, now) {
  if (!set.title || !set.who) return false;
  const inScope = me.admin || me.social || same(set.who, me.name) || has(me.manages, set.who);
  if (!canAssign(me) || !inScope) deny(key, `You cannot assign a task to ${set.who}.`);
  else if (!activePeople(me.team).some((p) => same(p.name, set.who))) deny(key, `${set.who} is not on the active team.`);
  else if (!STATUSES.includes(set.status)) deny(key, "That task has an unknown status.");
  else if (badLink(set.drive)) deny(key, "The Drive link must start with https://");
  else {
    const row = { ...set, id, _day: DATE.test(set._day) ? set._day : set.due };
    if (!me.admin) Object.assign(row, { created_by: me.name, updated_by: me.name });
    row.updated_at = stamp(set.updated_at, 0, now);
    if (!DATE.test(row._day)) {
      deny(key, "Set a due date on the task.");
      return false;
    }
    rows.set(key, row);
    return true;
  }
  return false;
}

function editTask(rows, key, current, change, me, deny, now) {
  const set = Object.fromEntries(Object.entries(change.set).filter(([field, value]) =>
    field !== "id" && field !== "_day" && !equal(value, current[field])));
  const fields = Object.keys(set).filter((field) => !STAMP_FIELDS.has(field));
  if (!fields.length) return false;
  // Someone else changed this task since this browser last read it: the newer change wins.
  const moved = change.base !== undefined && change.base !== (current.updated_at || "");
  if (moved && set.updated_at && time(set.updated_at) <= time(current.updated_at)) return false;

  const status = fields.filter((field) => STATUS_FIELDS.has(field));
  const brief = fields.filter((field) => !STATUS_FIELDS.has(field));
  const refuse = (list, message) => {
    for (const field of list) delete set[field];
    deny(key, message);
  };
  if (brief.length && !me.admin && !canEditBrief(current, me)) {
    refuse(brief, `Only ${current.created_by || "an admin"} can edit “${current.title}”.`);
  } else if (brief.length && badLink(set.drive)) {
    refuse(brief, "The Drive link must start with https://");
  } else if (brief.length && !me.admin && set.who && !activePeople(me.team).some((p) => same(p.name, set.who))) {
    refuse(brief, `${set.who} is not on the active team.`);
  }
  if (status.length) {
    if (!canMoveTask(current, me) && !canMarkDone(current, me)) refuse(status, `You cannot move “${current.title}”.`);
    else if (set.status && !STATUSES.includes(set.status)) refuse(status, "That task has an unknown status.");
    else if (set.status === "Done" ? !canMarkDone(current, me) : !canMoveTask(current, me)) {
      refuse(status, `You cannot mark “${current.title}” as ${set.status || "changed"}.`);
    }
  }
  if (!Object.keys(set).some((field) => !STAMP_FIELDS.has(field))) return false;
  if (!me.admin) {
    set.updated_by = me.name;
    if (set.created_by) set.created_by = me.name;
    if (set.done_by) set.done_by = me.name;
  }
  if (set.updated_at) set.updated_at = stamp(set.updated_at, time(current.updated_at), now);
  rows.set(key, { ...current, ...set });
  return true;
}

/** Device clocks can be wrong: never go back past the last change or far into the future. */
function stamp(value, after, now) {
  const limit = now.getTime() + 60000;
  const at = Math.max(Math.min(time(value) || now.getTime(), limit), after + 1);
  return new Date(at).toISOString();
}

function monthChange(rows, key, ym, set, me) {
  const current = rows.get(key);
  if (!MONTH.test(ym) || !isObject(set) || current?.frozen) return false;
  if (!set.frozen && time(set.updated_at) <= time(current?.updated_at)) return false;
  const row = { ...set };
  if (!me.admin) {
    if (current?.hr) row.hr = current.hr;
    else delete row.hr;
  }
  rows.set(key, row);
  // The running month is refreshed with every save, so on its own it is not worth a commit.
  return !!set.frozen;
}

function reportChange(rows, { key, set, remove }, me, deny) {
  const id = key.slice("report/".length);
  if (!key.startsWith("report/") || !ID.test(id) || remove || !isObject(set)) return false;
  const current = rows.get(key);
  if (current && equal(current, set)) return false;
  if (!me.admin && !same((current || set).who, me.name)) {
    deny(key, "You can only save your own report.");
    return false;
  }
  if (!DATE.test(set.date)) {
    deny(key, "The report needs a date.");
    return false;
  }
  if (badLink(set.drive)) {
    deny(key, "The Drive link must start with https://");
    return false;
  }
  rows.set(key, { ...current, ...set, id, who: me.admin ? set.who : me.name });
  return true;
}

function attendanceChange(rows, { key, set, remove }, me, deny) {
  const current = rows.get(key);
  if (remove) {
    if (!me.admin || !current) return false;
    rows.delete(key);
    return true;
  }
  if (!isObject(set) || (current && equal(current, set))) return false;
  if (key.startsWith("request/")) {
    if (!ID.test(key.slice("request/".length))) return false;
    const own = !current && same(set.who, me.name) && set.status === "Pending";
    if (!me.admin && !own) {
      deny(key, "Only an admin can decide an attendance request.");
      return false;
    }
    rows.set(key, { ...set, id: key.slice("request/".length) });
    return true;
  }
  const [type, friday, ...rest] = key.split("/");
  const name = rest.join("/");
  if (type !== "week" || !DATE.test(friday) || !name) return false;
  if (!me.admin) {
    if (!same(name, me.name)) {
      deny(key, "You can only set your own attendance.");
      return false;
    }
    if (current?.saved) {
      deny(key, "Your week is locked. Request a change instead.");
      return false;
    }
  }
  rows.set(key, me.admin ? set : { ...set, updated_by: me.name });
  return true;
}

/* ---------- Whole files: people and HR, admins only ---------- */

/** Returns a message when the new file must not be saved. */
export function refuseWholeFile(file, current, next, me) {
  if (!me.admin) return file === "hr" ? "Only admins can edit salaries and HR." : "Only admins can edit people.";
  if (!isObject(next)) return "That file is not valid.";
  if (file === "hr") {
    return Array.isArray(next.reviews) && isObject(next.work) && isObject(next.payroll) ? "" : "The HR file is incomplete.";
  }
  const people = everyone(next);
  if (people.length !== (next.people || []).length + 1) return "Every person needs a name.";
  if (new Set(people.map((p) => p.id)).size !== people.length) return "Two people have the same id. Use a different name.";
  if (new Set(people.map((p) => p.name.trim().toLowerCase())).size !== people.length) return "Two people have the same name.";
  const owner = next.owner;
  if (owner.id !== current.owner.id || owner.active === false || owner.access !== "admin") return "The owner must stay an active admin.";
  return "";
}
