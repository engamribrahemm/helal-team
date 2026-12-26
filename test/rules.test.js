import assert from "node:assert/strict";
import { test } from "node:test";
import { applyChanges, contextFor, refuseWholeFile, viewFor } from "../server/rules.js";

const team = {
  owner: { id: "amr", name: "Amr", access: "admin", active: true },
  people: [
    { id: "nouran", name: "Nouran", access: "member", email: "n@example.com" },
    { id: "gehad_helal", name: "Gehad Helal", access: "member" },
    { id: "seif", name: "Seif", access: "member", manages: ["Rahma"] },
    { id: "rahma", name: "Rahma", access: "member" },
    { id: "ganna", name: "Ganna", access: "member" },
    { id: "aya", name: "Aya", access: "admin", active: false },
  ],
};
const me = (id) => contextFor(team, id);
const at = (minute) => `2026-12-20T10:${String(minute).padStart(2, "0")}:00.000Z`;
const now = new Date("2026-12-20T11:00:00.000Z");
const task = (id, who, created_by, extra = {}) => ({ id, who, created_by, title: id, status: "To do", due: "2026-12-20", drive: "", updated_at: at(0), updated_by: created_by, ...extra });
const tasks = (...list) => ({ note: "keep", removed_ids: [], months: {}, days: [{ date: "2026-12-20", source: "Helal board", tasks: list }] });
const find = (data, id) => data.days.flatMap((d) => d.tasks).find((t) => t.id === id);
const run = (file, data, who, ...changes) => applyChanges(file, data, changes, me(who), now);
const move = (id, status, minute = 5, base = at(0)) => ({ key: `task/${id}`, base, set: { status, updated_at: at(minute), updated_by: "x" } });

test("inactive people have no access", () => {
  assert.equal(me("aya"), null);
  assert.equal(me("nobody"), null);
});

test("a member moves their own task but cannot mark it done", () => {
  const data = tasks(task("t-1", "Rahma", "Gehad Helal"));
  const moved = run("tasks", data, "rahma", move("t-1", "Review"));
  assert.equal(find(moved.data, "t-1").status, "Review");
  assert.equal(find(moved.data, "t-1").updated_by, "Rahma");
  assert.equal(moved.data.note, "keep");
  const done = run("tasks", data, "rahma", move("t-1", "Done"));
  assert.equal(done.changed, false);
  assert.equal(done.denied.length, 1);
});

test("a member cannot touch someone else's task", () => {
  const data = tasks(task("t-1", "Ganna", "Amr"));
  assert.equal(run("tasks", data, "rahma", move("t-1", "Review")).changed, false);
  assert.equal(run("tasks", data, "rahma", { key: "removed/t-1", set: true }).changed, false);
  assert.equal(run("tasks", data, "rahma", { key: "task/t-1", base: at(0), set: { title: "Mine", updated_at: at(5) } }).changed, false);
});

test("a lead can finish managed work only", () => {
  const data = tasks(task("t-1", "Rahma", "Amr"), task("t-2", "Ganna", "Amr"));
  assert.equal(run("tasks", data, "seif", move("t-1", "Done")).changed, true);
  assert.equal(run("tasks", data, "seif", move("t-2", "Done")).changed, false);
});

test("only the creator, Nouran, and admins edit a brief", () => {
  const data = tasks(task("t-1", "Rahma", "Gehad Helal"));
  const edit = { key: "task/t-1", base: at(0), set: { title: "New", created_by: "Amr", updated_at: at(5) } };
  assert.equal(run("tasks", data, "rahma", edit).changed, false);
  assert.equal(find(run("tasks", data, "gehad_helal", edit).data, "t-1").created_by, "Gehad Helal");
  assert.equal(find(run("tasks", data, "nouran", edit).data, "t-1").created_by, "Nouran");
  assert.equal(run("tasks", data, "amr", edit).changed, true);
});

test("two people changing different parts of a task both keep their change", () => {
  const data = tasks(task("t-1", "Rahma", "Gehad Helal"));
  const edited = run("tasks", data, "gehad_helal", { key: "task/t-1", base: at(0), set: { title: "New", updated_at: at(5) } }).data;
  const both = find(run("tasks", edited, "rahma", move("t-1", "In progress", 6)).data, "t-1");
  assert.equal(both.title, "New");
  assert.equal(both.status, "In progress");
});

test("an older change does not undo a newer one", () => {
  const data = tasks(task("t-1", "Rahma", "Amr", { status: "Done", updated_at: at(30) }));
  assert.equal(run("tasks", data, "rahma", move("t-1", "Review", 10, at(0))).changed, false);
});

test("a wrong device clock cannot block or freeze a task", () => {
  const data = tasks(task("t-1", "Rahma", "Amr", { updated_at: at(30) }));
  const slow = find(run("tasks", data, "rahma", move("t-1", "Review", 10, at(30))).data, "t-1");
  assert.ok(slow.updated_at > at(30));
  const future = { key: "task/t-1", base: at(30), set: { status: "Review", updated_at: "2030-01-01T00:00:00.000Z" } };
  assert.ok(find(run("tasks", data, "rahma", future).data, "t-1").updated_at < "2026-12-20T11:02");
});

test("adding tasks: social and leads in scope, signed with their own name", () => {
  const add = (who, extra = {}) => ({ key: "task/t-new", set: { ...task("t-new", who, "Amr"), _day: "2026-12-20", ...extra } });
  assert.equal(find(run("tasks", tasks(), "nouran", add("Ganna")).data, "t-new").created_by, "Nouran");
  assert.equal(run("tasks", tasks(), "seif", add("Rahma")).changed, true);
  assert.equal(run("tasks", tasks(), "seif", add("Ganna")).changed, false);
  assert.equal(run("tasks", tasks(), "rahma", add("Rahma")).changed, false);
  assert.equal(run("tasks", tasks(), "nouran", add("Aya")).changed, false);
  assert.equal(run("tasks", tasks(), "nouran", add("Ganna", { drive: "javascript:alert(1)" })).changed, false);
});

test("a removed task stays removed", () => {
  const gone = run("tasks", tasks(task("t-1", "Rahma", "Gehad Helal")), "gehad_helal", { key: "removed/t-1", set: true }).data;
  assert.equal(find(gone, "t-1"), undefined);
  assert.deepEqual(gone.removed_ids, ["t-1"]);
  assert.equal(run("tasks", gone, "amr", { key: "task/t-1", set: task("t-1", "Rahma", "Amr") }).changed, false);
});

test("month totals: scores stay admin-only and closed months stay closed", () => {
  const data = { ...tasks(task("t-1", "Rahma", "Amr")), months: {
    "2026-11": { frozen: true, updated_at: at(0), people: { Rahma: { done: 9 } } },
    "2026-12": { frozen: false, updated_at: at(0), hr: { people: { Rahma: { total: 4 } } } },
  } };
  const month = (ym, extra = {}) => ({ key: `month/${ym}`, set: { updated_at: at(9), hr: { people: {} }, people: {}, ...extra } });
  assert.equal(run("tasks", data, "rahma", month("2026-12")).changed, false);
  const saved = run("tasks", data, "rahma", month("2026-12"), month("2026-11"), move("t-1", "Review")).data;
  assert.equal(saved.months["2026-12"].hr.people.Rahma.total, 4);
  assert.equal(saved.months["2026-12"].updated_at, at(9));
  assert.equal(saved.months["2026-11"].people.Rahma.done, 9);
  assert.equal(viewFor("tasks", data, me("rahma")).months["2026-12"].hr, undefined);
});

test("reports: own only, and members read only their own", () => {
  const report = (id, who) => ({ id, who, date: "2026-12-20", finished: "x", created_at: at(0) });
  const data = { reports: [report("r-1", "Rahma"), report("r-2", "Ganna")] };
  assert.equal(run("reports", data, "rahma", { key: "report/r-1", set: { ...report("r-1", "Rahma"), finished: "y" } }).changed, true);
  assert.equal(run("reports", data, "rahma", { key: "report/r-2", set: { ...report("r-2", "Rahma"), finished: "y" } }).changed, false);
  assert.equal(run("reports", data, "rahma", { key: "report/r-3", set: report("r-3", "Ganna") }).changed, false);
  assert.deepEqual(viewFor("reports", data, me("rahma")).reports.map((r) => r.id), ["r-1"]);
  assert.deepEqual(viewFor("reports", data, me("seif")).reports.map((r) => r.id), ["r-1"]);
  assert.equal(viewFor("reports", data, me("nouran")).reports.length, 2);
});

test("attendance: own week until locked, requests decided by admins", () => {
  const data = { weeks: { "2026-12-18": { start: "2026-12-18", people: { Rahma: { saved: true, days: {} } } } }, requests: [] };
  const week = (friday, name) => ({ key: `week/${friday}/${name}`, set: { saved: true, days: { [friday]: "Home" } } });
  assert.equal(run("attendance", data, "rahma", week("2026-12-25", "Rahma")).changed, true);
  assert.equal(run("attendance", data, "rahma", week("2026-12-18", "Rahma")).changed, false);
  assert.equal(run("attendance", data, "rahma", week("2026-12-25", "Ganna")).changed, false);
  assert.equal(run("attendance", data, "amr", week("2026-12-18", "Rahma")).changed, true);
  const ask = (status) => ({ key: "request/ar-1", set: { id: "ar-1", who: "Rahma", status } });
  assert.equal(run("attendance", data, "rahma", ask("Approved")).changed, false);
  const asked = run("attendance", data, "rahma", ask("Pending")).data;
  assert.equal(run("attendance", asked, "rahma", ask("Approved")).changed, false);
  assert.equal(run("attendance", asked, "amr", ask("Approved")).data.requests[0].status, "Approved");
});

test("salaries: a member receives only their own numbers", () => {
  const hr = {
    work: { Rahma: {}, Ganna: {} }, weights: {}, months: { "2026-11": { people: { Ganna: { total: 3 } } } },
    reviews: [{ who: "Ganna" }, { who: "Rahma" }], attitude: [], warnings: [{ who: "Ganna" }], rewards: [],
    payroll: {
      base: { Rahma: 111, Ganna: 222 }, interns: ["Ganna"], scheduled_days: { Ganna: { "2026-12": 12 } },
      manual: [{ id: "p1", who: "Ganna", days: 1 }], waived: ["auto-report-Ganna-2026-12-01", "auto-report-Rahma-2026-12-01"],
      archived: { Aya: { base: 333 } }, sheet: { entitlements: { Ganna: 444 } },
    },
  };
  const view = viewFor("hr", hr, me("rahma"));
  assert.deepEqual(view.payroll.base, { Rahma: 111 });
  assert.deepEqual(view.reviews, [{ who: "Rahma" }]);
  assert.deepEqual(view.payroll.waived, ["auto-report-Rahma-2026-12-01"]);
  const { work, ...rest } = view;
  assert.doesNotMatch(JSON.stringify(rest), /Ganna|Aya|222|333|444/);
  for (const id of ["nouran", "seif"]) assert.doesNotMatch(JSON.stringify(viewFor("hr", hr, me(id)).payroll), /\d{3}/);
  assert.equal(viewFor("hr", hr, me("amr")), hr);
  assert.doesNotMatch(JSON.stringify(viewFor("team", team, me("rahma"))), /example\.com/);
});

test("people and HR files: admins only, and the owner stays an admin", () => {
  const next = structuredClone(team);
  assert.ok(refuseWholeFile("team", team, next, me("nouran")));
  assert.ok(refuseWholeFile("hr", {}, { reviews: [], work: {}, payroll: {} }, me("seif")));
  assert.equal(refuseWholeFile("team", team, next, me("amr")), "");
  assert.ok(refuseWholeFile("team", team, { ...next, owner: { ...next.owner, access: "member" } }, me("amr")));
  assert.ok(refuseWholeFile("team", team, { ...next, people: [...next.people, { id: "seif", name: "Seif 2" }] }, me("amr")));
});
