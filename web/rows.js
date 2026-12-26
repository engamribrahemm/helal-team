// Shared by the board (app.js) and the server (server/rules.js).
// Splits a data file into keyed rows so only changed rows travel, and puts it back together.
globalThis.HelalRows = {
  tasks: {
    read(file) {
      const rows = new Map();
      for (const day of file?.days || []) {
        for (const task of day.tasks || []) if (task?.id) rows.set(`task/${task.id}`, { ...task, _day: day.date });
      }
      for (const id of file?.removed_ids || []) rows.set(`removed/${id}`, true);
      for (const [ym, row] of Object.entries(file?.months || {})) rows.set(`month/${ym}`, row);
      return rows;
    },
    write(file, rows) {
      const days = new Map();
      const removed = [];
      const months = {};
      for (const [key, row] of rows) {
        const id = key.slice(key.indexOf("/") + 1);
        if (key.startsWith("removed/")) removed.push(id);
        else if (key.startsWith("month/")) months[id] = row;
        else if (!rows.has(`removed/${id}`)) {
          const { _day, ...task } = row;
          const date = _day || task.due || "";
          if (!days.has(date)) days.set(date, []);
          days.get(date).push(task);
        }
      }
      return {
        ...file,
        removed_ids: removed,
        months,
        days: [...days].sort((a, b) => a[0].localeCompare(b[0])).map(([date, tasks]) => ({ date, source: "Helal board", tasks })),
      };
    },
  },
  reports: {
    read(file) {
      return new Map((file?.reports || []).filter((r) => r?.id).map((r) => [`report/${r.id}`, r]));
    },
    write(file, rows) {
      const time = (r) => Date.parse(r.created_at || 0) || 0;
      return { ...file, reports: [...rows.values()].sort((a, b) => time(b) - time(a)) };
    },
  },
  attendance: {
    read(file) {
      const rows = new Map();
      for (const [friday, week] of Object.entries(file?.weeks || {})) {
        for (const [name, row] of Object.entries(week?.people || {})) rows.set(`week/${friday}/${name}`, row);
      }
      for (const req of file?.requests || []) if (req?.id) rows.set(`request/${req.id}`, req);
      return rows;
    },
    write(file, rows) {
      const weeks = {};
      const requests = [];
      for (const [key, row] of rows) {
        if (key.startsWith("request/")) {
          requests.push(row);
          continue;
        }
        const [, friday, ...name] = key.split("/");
        weeks[friday] ||= { start: friday, people: {} };
        weeks[friday].people[name.join("/")] = row;
      }
      return { ...file, weeks, requests };
    },
  },
};
