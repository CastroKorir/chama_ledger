const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const Database = require("better-sqlite3");
const session = require("express-session");
const SqliteStore = require("better-sqlite3-session-store")(session);
const helmet = require("helmet");
const bcrypt = require("bcryptjs");

const app = express();
const PORT = process.env.PORT || 4000;
const IN_PRODUCTION = process.env.NODE_ENV === "production";

const DATA_DIR = process.env.DATA_DIR || __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, "chama.db"));

function getSessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (IN_PRODUCTION) {
    console.error("SESSION_SECRET is not set. Refusing to start.");
    process.exit(1);
  }
  const file = path.join(DATA_DIR, ".session-secret");
  if (fs.existsSync(file)) return fs.readFileSync(file, "utf8").trim();
  const secret = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(file, secret);
  return secret;
}

// ---------- Helpers ----------
function normalizePhone(p) {
  let s = String(p || "").replace(/[\s\-()]/g, "");
  if (s.startsWith("+254")) s = "0" + s.slice(4);
  else if (s.startsWith("254")) s = "0" + s.slice(3);
  return s;
}

function newPin() {
  return String(crypto.randomInt(0, 10000)).padStart(4, "0");
}

function today() {
  return new Date().toLocaleDateString("en-CA");
}

// Returns true only when the column was just added
function addColumnIfMissing(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (cols.some((c) => c.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}

// Blocks a login key for 15 minutes after 5 wrong attempts
const attempts = new Map();
function isBlocked(key) {
  const a = attempts.get(key);
  if (!a || !a.until) return false;
  if (a.until > Date.now()) return true;
  attempts.delete(key);
  return false;
}
function recordFailure(key) {
  const a = attempts.get(key) || { count: 0 };
  a.count += 1;
  if (a.count >= 5) {
    a.until = Date.now() + 15 * 60 * 1000;
    a.count = 0;
  }
  attempts.set(key, a);
}
function clearFailures(key) {
  attempts.delete(key);
}
const BLOCKED_MSG = "Too many wrong attempts. Try again in 15 minutes.";

// At most 5 new chamas per IP address per hour
const signups = new Map();
function signupAllowed(ip) {
  const now = Date.now();
  const recent = (signups.get(ip) || []).filter((t) => now - t < 3600000);
  if (recent.length >= 5) return false;
  recent.push(now);
  signups.set(ip, recent);
  return true;
}

// ---------- Tables ----------
db.exec(`
  CREATE TABLE IF NOT EXISTS chamas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    plan TEXT NOT NULL DEFAULT 'free',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    pin_hash TEXT
  );

  CREATE TABLE IF NOT EXISTS memberships (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id INTEGER NOT NULL,
    person_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    exit_date TEXT,
    joined_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (group_id, person_id)
  );

  CREATE TABLE IF NOT EXISTS contributions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id INTEGER NOT NULL,
    amount INTEGER NOT NULL,
    date TEXT NOT NULL,
    note TEXT
  );

  CREATE TABLE IF NOT EXISTS fee_bands (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    min_amount INTEGER NOT NULL,
    max_amount INTEGER NOT NULL,
    fee INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id INTEGER NOT NULL,
    actor_key TEXT,
    actor_name TEXT,
    actor_role TEXT,
    action TEXT NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_audit_group ON audit_log(group_id, id);
`);

addColumnIfMissing("contributions", "fee", "INTEGER NOT NULL DEFAULT 0");
addColumnIfMissing("contributions", "group_id", "INTEGER");
addColumnIfMissing("users", "group_id", "INTEGER");
addColumnIfMissing("memberships", "role", "TEXT NOT NULL DEFAULT 'member'");
addColumnIfMissing("contributions", "voided", "INTEGER NOT NULL DEFAULT 0");
addColumnIfMissing("contributions", "void_reason", "TEXT");
addColumnIfMissing("contributions", "voided_by", "TEXT");
addColumnIfMissing("contributions", "recorded_by", "TEXT");
// Records that already existed count as confirmed
if (addColumnIfMissing("contributions", "confirmed", "INTEGER NOT NULL DEFAULT 0")) {
  db.exec("UPDATE contributions SET confirmed = 1");
}

const bandCount = db.prepare("SELECT COUNT(*) AS n FROM fee_bands").get();
if (bandCount.n === 0) {
  const insert = db.prepare(
    "INSERT INTO fee_bands (min_amount, max_amount, fee) VALUES (?, ?, ?)"
  );
  [
    [1, 100, 0], [101, 500, 7], [501, 1000, 13], [1001, 1500, 23],
    [1501, 2500, 33], [2501, 3500, 53], [3501, 5000, 57], [5001, 7500, 78],
    [7501, 10000, 90], [10001, 15000, 100], [15001, 20000, 105], [20001, 250000, 108]
  ].forEach((b) => insert.run(...b));
}

db.exec(`
  UPDATE contributions SET group_id = (SELECT MIN(id) FROM chamas) WHERE group_id IS NULL;
  UPDATE users SET group_id = (SELECT MIN(id) FROM chamas) WHERE group_id IS NULL;
  CREATE INDEX IF NOT EXISTS idx_contrib_group ON contributions(group_id);
  CREATE INDEX IF NOT EXISTS idx_memberships_group ON memberships(group_id);
  CREATE INDEX IF NOT EXISTS idx_memberships_person ON memberships(person_id);
`);

function feeFor(amount) {
  const band = db
    .prepare("SELECT fee FROM fee_bands WHERE ? BETWEEN min_amount AND max_amount")
    .get(amount);
  return band ? band.fee : 0;
}

// ---------- Roles and permissions ----------
const PERMS = {
  chairperson: ["view", "members", "record", "void", "propose", "approve", "roles", "audit", "confirm", "remove", "rename", "group_pdf"],
  treasurer: ["view", "record", "void", "propose", "approve", "audit", "confirm", "group_pdf"],
  secretary: ["view", "members", "record", "void", "propose", "group_pdf"],
  auditor: ["view", "audit", "group_pdf"],
  member: []
};
const ROLE_LABELS = {
  chairperson: "Chairperson",
  treasurer: "Treasurer",
  secretary: "Secretary",
  auditor: "Auditor",
  member: "Member"
};

// ---------- Middleware ----------
if (IN_PRODUCTION) app.set("trust proxy", 1);

app.use(helmet());
app.use(express.json());

app.use(
  session({
    secret: getSessionSecret(),
    resave: false,
    saveUninitialized: false,
    store: new SqliteStore({
      client: new Database(path.join(DATA_DIR, "sessions.db")),
      expired: { clear: true, intervalMs: 15 * 60 * 1000 }
    }),
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: IN_PRODUCTION,
      maxAge: 8 * 60 * 60 * 1000
    }
  })
);

app.use(express.static(path.join(__dirname, "public")));

// Works out who is asking, with their role read fresh from the database
app.use((req, res, next) => {
  const s = req.session;
  req.actor = null;
  if (s.userId && s.groupId) {
    req.actor = {
      kind: "user",
      key: "u" + s.userId,
      name: s.username,
      role: "chairperson",
      membershipId: null
    };
  } else if (s.memberId && s.groupId) {
    const ms = db
      .prepare(
        `SELECT ms.status, ms.role, p.name
         FROM memberships ms JOIN people p ON p.id = ms.person_id
         WHERE ms.id = ? AND ms.group_id = ?`
      )
      .get(s.memberId, s.groupId);
    if (ms && ms.status === "active") {
      req.actor = {
        kind: "member",
        key: "m" + s.memberId,
        name: ms.name,
        role: ms.role || "member",
        membershipId: s.memberId
      };
    }
  }
  next();
});

function requireLogin(req, res, next) {
  if (req.actor) return next();
  // A member who has exited loses access straight away
  if (req.session.memberId && !req.session.userId) {
    return req.session.destroy(() =>
      res.status(401).json({ error: "Your access to this chama has ended." })
    );
  }
  res.status(401).json({ error: "Please log in first." });
}

// Use as: app.post(url, need("record"), handler)
function need(perm) {
  return [
    requireLogin,
    (req, res, next) => {
      if (!(PERMS[req.actor.role] || []).includes(perm)) {
        return res.status(403).json({
          error: `Your role (${ROLE_LABELS[req.actor.role]}) is not allowed to do this.`
        });
      }
      next();
    }
  ];
}

function audit(req, action, detail) {
  db.prepare(
    `INSERT INTO audit_log (group_id, actor_key, actor_name, actor_role, action, detail)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    req.session.groupId,
    req.actor.key,
    req.actor.name,
    req.actor.role,
    action,
    String(detail || "").slice(0, 300)
  );
}

// People in this chama who are allowed to approve
function approverCount(gid) {
  const a = db.prepare("SELECT COUNT(*) AS n FROM users WHERE group_id = ?").get(gid).n;
  const b = db
    .prepare(
      "SELECT COUNT(*) AS n FROM memberships WHERE group_id = ? AND status = 'active' AND role IN ('treasurer','chairperson')"
    )
    .get(gid).n;
  return a + b;
}

// Can this person approve something proposed by requestedByKey?
// A different official must approve, unless the chama has only one approver.
function mayApprove(req, requestedByKey) {
  if (!(PERMS[req.actor.role] || []).includes("approve")) return false;
  if (req.actor.key !== requestedByKey) return true;
  return approverCount(req.session.groupId) <= 1;
}

const core = {
  PERMS, ROLE_LABELS, need, requireLogin, audit, mayApprove,
  feeFor, today, addColumnIfMissing
};

const loansApi = require("./loans")(app, db, core);
const exitsApi = require("./exits")(app, db, core, loansApi);
require("./roles")(app, db, core, exitsApi);
require("./statements")(app, db, core, loansApi, exitsApi);

// ---------- Login ----------
function personGroups(personId) {
  return db
    .prepare(
      `SELECT ms.id AS membership_id, c.name AS group_name
       FROM memberships ms
       JOIN chamas c ON c.id = ms.group_id
       WHERE ms.person_id = ? AND ms.status = 'active' AND c.status = 'active'
       ORDER BY c.name`
    )
    .all(personId);
}

function enterGroup(req, membershipId) {
  const row = db
    .prepare(
      `SELECT ms.id, ms.group_id, c.name AS group_name, p.name
       FROM memberships ms
       JOIN chamas c ON c.id = ms.group_id
       JOIN people p ON p.id = ms.person_id
       WHERE ms.id = ? AND ms.person_id = ?
         AND ms.status = 'active' AND c.status = 'active'`
    )
    .get(membershipId, req.session.personId);
  if (!row) return false;
  req.session.memberId = row.id;
  req.session.groupId = row.group_id;
  req.session.groupName = row.group_name;
  req.session.memberName = row.name;
  return true;
}

app.get("/api/auth/status", (req, res) => {
  const s = req.session;

  if (s.memberId && !s.userId && !req.actor) {
    return s.destroy(() =>
      res.json({
        loggedIn: false, role: null, roleLabel: null, perms: [], name: null,
        groupName: null, pendingGroups: null, canSwitch: false
      })
    );
  }

  let pendingGroups = null;
  let canSwitch = false;
  if (!req.actor && s.personId) pendingGroups = personGroups(s.personId);
  if (req.actor && req.actor.kind === "member") {
    canSwitch = personGroups(s.personId).length > 1;
  }
  const role = req.actor ? req.actor.role : null;
  res.json({
    loggedIn: Boolean(req.actor),
    role,
    roleLabel: role ? ROLE_LABELS[role] : null,
    perms: role ? PERMS[role] : [],
    name: req.actor ? req.actor.name : null,
    groupName: s.groupName || null,
    pendingGroups,
    canSwitch
  });
});

app.post("/api/auth/signup-group", (req, res) => {
  if (!signupAllowed(req.ip)) {
    return res
      .status(429)
      .json({ error: "Too many sign-ups from this connection. Try again later." });
  }
  const groupName = String(req.body.group_name || "").trim();
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  if (groupName.length < 3 || groupName.length > 60) {
    return res.status(400).json({ error: "The chama name must be 3 to 60 characters." });
  }
  if (username.length < 3 || username.length > 40) {
    return res.status(400).json({ error: "The username must be 3 to 40 characters." });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: "The password must be at least 8 characters." });
  }
  const taken = db
    .prepare("SELECT id FROM users WHERE lower(username) = lower(?)")
    .get(username);
  if (taken) {
    return res.status(400).json({ error: "That username is taken. Choose another." });
  }
  const hash = bcrypt.hashSync(password, 10);
  const created = db.transaction(() => {
    const g = db.prepare("INSERT INTO chamas (name) VALUES (?)").run(groupName);
    const u = db
      .prepare("INSERT INTO users (username, password_hash, group_id) VALUES (?, ?, ?)")
      .run(username, hash, g.lastInsertRowid);
    return { groupId: g.lastInsertRowid, userId: u.lastInsertRowid };
  })();
  req.session.regenerate(() => {
    req.session.userId = created.userId;
    req.session.username = username;
    req.session.groupId = created.groupId;
    req.session.groupName = groupName;
    res.json({ ok: true });
  });
});

app.post("/api/auth/login", (req, res) => {
  const { username, password } = req.body;
  const cleanName = (username || "").trim();
  const key = "admin:" + cleanName.toLowerCase();
  if (isBlocked(key)) {
    return res.status(429).json({ error: BLOCKED_MSG });
  }
  const user = db
    .prepare(
      `SELECT u.*, c.name AS group_name, c.status AS group_status
       FROM users u LEFT JOIN chamas c ON c.id = u.group_id
       WHERE lower(u.username) = lower(?)`
    )
    .get(cleanName);
  if (!user || !bcrypt.compareSync(password || "", user.password_hash)) {
    recordFailure(key);
    return res.status(401).json({ error: "Wrong username or password." });
  }
  if (user.group_status !== "active") {
    return res
      .status(403)
      .json({ error: "This chama is not active. Please contact support." });
  }
  clearFailures(key);
  req.session.regenerate(() => {
    req.session.userId = user.id;
    req.session.username = user.username;
    req.session.groupId = user.group_id;
    req.session.groupName = user.group_name;
    res.json({ ok: true });
  });
});

// Members and officials log in with phone number + PIN
app.post("/api/auth/member-login", (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const pin = String(req.body.pin || "");
  const key = "member:" + phone;
  if (isBlocked(key)) {
    return res.status(429).json({ error: BLOCKED_MSG });
  }
  const person = db.prepare("SELECT * FROM people WHERE phone = ?").get(phone);
  if (!person || !person.pin_hash || !bcrypt.compareSync(pin, person.pin_hash)) {
    recordFailure(key);
    return res.status(401).json({ error: "Wrong phone number or PIN." });
  }
  clearFailures(key);
  const groups = personGroups(person.id);
  if (groups.length === 0) {
    return res
      .status(403)
      .json({ error: "You are not an active member of any chama." });
  }
  req.session.regenerate(() => {
    req.session.personId = person.id;
    if (groups.length === 1) enterGroup(req, groups[0].membership_id);
    res.json({ ok: true });
  });
});

app.post("/api/auth/choose-group", (req, res) => {
  if (!req.session.personId) {
    return res.status(401).json({ error: "Please log in first." });
  }
  if (!enterGroup(req, Number(req.body.membership_id))) {
    return res.status(400).json({ error: "You cannot open that chama." });
  }
  res.json({ ok: true });
});

app.post("/api/auth/switch-group", (req, res) => {
  if (!req.session.personId) {
    return res.status(403).json({ error: "Only members can switch chamas." });
  }
  delete req.session.memberId;
  delete req.session.groupId;
  delete req.session.groupName;
  delete req.session.memberName;
  res.json({ ok: true });
});

app.post("/api/auth/change-pin", (req, res) => {
  if (!req.session.memberId || !req.session.personId) {
    return res.status(403).json({ error: "Only members can change their PIN here." });
  }
  const { current, next } = req.body;
  if (!/^\d{4,6}$/.test(String(next || ""))) {
    return res.status(400).json({ error: "The new PIN must be 4 to 6 digits." });
  }
  const person = db
    .prepare("SELECT * FROM people WHERE id = ?")
    .get(req.session.personId);
  const key = "member:" + person.phone;
  if (isBlocked(key)) {
    return res.status(429).json({ error: BLOCKED_MSG });
  }
  if (!person.pin_hash || !bcrypt.compareSync(String(current || ""), person.pin_hash)) {
    recordFailure(key);
    return res.status(401).json({ error: "Your current PIN is wrong." });
  }
  clearFailures(key);
  db.prepare("UPDATE people SET pin_hash = ? WHERE id = ?").run(
    bcrypt.hashSync(String(next), 10),
    person.id
  );
  res.json({ ok: true });
});

app.post("/api/auth/logout", (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

// ---------- Chama settings ----------
app.put("/api/chama", need("rename"), (req, res) => {
  const name = String(req.body.name || "").trim();
  if (name.length < 3 || name.length > 60) {
    return res.status(400).json({ error: "The chama name must be 3 to 60 characters." });
  }
  db.prepare("UPDATE chamas SET name = ? WHERE id = ?").run(name, req.session.groupId);
  req.session.groupName = name;
  audit(req, "chama.renamed", name);
  res.json({ ok: true });
});

// ---------- Members ----------
app.get("/api/members", requireLogin, (req, res) => {
  const gid = req.session.groupId;
  if (req.actor.role === "member") {
    return res.json(
      db
        .prepare(
          `SELECT ms.id, p.name, p.phone
           FROM memberships ms JOIN people p ON p.id = ms.person_id
           WHERE ms.id = ? AND ms.group_id = ?`
        )
        .all(req.actor.membershipId, gid)
    );
  }
  res.json(
    db
      .prepare(
        `SELECT ms.id, p.name, p.phone, ms.role,
                (p.pin_hash IS NOT NULL) AS has_pin,
                ((SELECT COUNT(*) FROM memberships x WHERE x.person_id = p.id) = 1) AS can_reset_pin
         FROM memberships ms JOIN people p ON p.id = ms.person_id
         WHERE ms.group_id = ? AND ms.status = 'active'
         ORDER BY p.name`
      )
      .all(gid)
  );
});

app.post("/api/members", need("members"), (req, res) => {
  const gid = req.session.groupId;
  const name = (req.body.name || "").trim();
  const phone = normalizePhone(req.body.phone);
  if (!name || !phone) {
    return res.status(400).json({ error: "Name and phone are required" });
  }
  if (!/^0[17]\d{8}$/.test(phone)) {
    return res
      .status(400)
      .json({ error: "Enter a Kenyan phone number like 0712345678." });
  }

  const existing = db.prepare("SELECT * FROM people WHERE phone = ?").get(phone);
  if (existing) {
    const already = db
      .prepare("SELECT id, status FROM memberships WHERE group_id = ? AND person_id = ?")
      .get(gid, existing.id);
    if (already) {
      return res.status(400).json({
        error:
          already.status === "exited"
            ? "This person has exited your chama. Reinstate them from the Exited members list."
            : "This person is already in your chama."
      });
    }
    let pin = null;
    if (!existing.pin_hash) {
      pin = newPin();
      db.prepare("UPDATE people SET pin_hash = ? WHERE id = ?").run(
        bcrypt.hashSync(pin, 10),
        existing.id
      );
    }
    const r = db
      .prepare("INSERT INTO memberships (group_id, person_id) VALUES (?, ?)")
      .run(gid, existing.id);
    audit(req, "member.added", `${existing.name} (${phone})`);
    return res
      .status(201)
      .json({ id: r.lastInsertRowid, name: existing.name, phone, pin });
  }

  const pin = newPin();
  const id = db.transaction(() => {
    const p = db
      .prepare("INSERT INTO people (phone, name, pin_hash) VALUES (?, ?, ?)")
      .run(phone, name, bcrypt.hashSync(pin, 10));
    const m = db
      .prepare("INSERT INTO memberships (group_id, person_id) VALUES (?, ?)")
      .run(gid, p.lastInsertRowid);
    return m.lastInsertRowid;
  })();
  audit(req, "member.added", `${name} (${phone})`);
  res.status(201).json({ id, name, phone, pin });
});

app.post("/api/members/:id/reset-pin", need("members"), (req, res) => {
  const ms = db
    .prepare(
      `SELECT ms.id, ms.person_id, p.name FROM memberships ms
       JOIN people p ON p.id = ms.person_id
       WHERE ms.id = ? AND ms.group_id = ?`
    )
    .get(req.params.id, req.session.groupId);
  if (!ms) {
    return res.status(404).json({ error: "Member not found" });
  }
  const count = db
    .prepare("SELECT COUNT(*) AS n FROM memberships WHERE person_id = ?")
    .get(ms.person_id).n;
  if (count > 1) {
    return res.status(403).json({
      error: "This person is also in other chamas, so only they can change their PIN."
    });
  }
  const pin = newPin();
  db.prepare("UPDATE people SET pin_hash = ? WHERE id = ?").run(
    bcrypt.hashSync(pin, 10),
    ms.person_id
  );
  audit(req, "member.pin_reset", ms.name);
  res.json({ pin });
});

app.delete("/api/members/:id", need("remove"), (req, res) => {
  const gid = req.session.groupId;
  const ms = db
    .prepare(
      `SELECT ms.id, ms.person_id, p.name FROM memberships ms
       JOIN people p ON p.id = ms.person_id
       WHERE ms.id = ? AND ms.group_id = ?`
    )
    .get(req.params.id, gid);
  if (!ms) {
    return res.status(404).json({ error: "Member not found" });
  }
  const used = db
    .prepare("SELECT COUNT(*) AS n FROM contributions WHERE member_id = ? AND group_id = ?")
    .get(ms.id, gid);
  if (used.n > 0) {
    return res.status(400).json({
      error: "This member has contributions and cannot be deleted. Use Exit instead."
    });
  }
  const hasLoans = db
    .prepare("SELECT COUNT(*) AS n FROM loans WHERE member_id = ? AND group_id = ?")
    .get(ms.id, gid);
  if (hasLoans.n > 0) {
    return res.status(400).json({
      error: "This member has loans and cannot be deleted. Use Exit instead."
    });
  }
  db.transaction(() => {
    db.prepare("DELETE FROM memberships WHERE id = ?").run(ms.id);
    const left = db
      .prepare("SELECT COUNT(*) AS n FROM memberships WHERE person_id = ?")
      .get(ms.person_id).n;
    if (left === 0) db.prepare("DELETE FROM people WHERE id = ?").run(ms.person_id);
  })();
  audit(req, "member.deleted", ms.name);
  res.json({ ok: true });
});

// ---------- Contributions ----------
app.get("/api/contributions", requireLogin, (req, res) => {
  const own = req.actor.role === "member";
  const params = [req.session.groupId];
  if (own) params.push(req.actor.membershipId);
  const rows = db
    .prepare(
      `SELECT c.id, c.amount, c.fee, c.date, c.note, c.voided, c.void_reason,
              c.confirmed, p.name
       FROM contributions c
       JOIN memberships ms ON ms.id = c.member_id
       JOIN people p ON p.id = ms.person_id
       WHERE c.group_id = ? AND ms.status = 'active' ${own ? "AND c.member_id = ?" : ""}
       ORDER BY c.date DESC, c.id DESC`
    )
    .all(...params);
  res.json(rows);
});

app.post("/api/contributions", need("record"), (req, res) => {
  const gid = req.session.groupId;
  const { member_id, amount, date, note, use_mpesa } = req.body;
  if (!member_id || !Number.isInteger(amount) || amount <= 0 || !date) {
    return res
      .status(400)
      .json({ error: "Member, a whole positive amount and a date are required" });
  }
  const ms = db
    .prepare(
      `SELECT ms.id, p.name FROM memberships ms
       JOIN people p ON p.id = ms.person_id
       WHERE ms.id = ? AND ms.group_id = ? AND ms.status = 'active'`
    )
    .get(member_id, gid);
  if (!ms) {
    return res.status(400).json({ error: "That member is not in your chama." });
  }
  if (use_mpesa && amount > 250000) {
    return res
      .status(400)
      .json({ error: "M-Pesa allows at most KES 250,000 per transaction" });
  }
  const fee = use_mpesa ? feeFor(amount) : 0;
  const result = db
    .prepare(
      `INSERT INTO contributions (member_id, group_id, amount, fee, date, note, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(ms.id, gid, amount, fee, date, note || "", req.actor.name);
  audit(req, "contribution.recorded", `${ms.name}: KES ${amount} on ${date}`);
  res.status(201).json({ id: result.lastInsertRowid, fee });
});

// Void an entry with a reason. The original line stays visible.
app.post("/api/contributions/:id/void", need("void"), (req, res) => {
  const reason = String(req.body.reason || "").trim().slice(0, 200);
  if (!reason) {
    return res.status(400).json({ error: "A reason is required to void an entry." });
  }
  const row = db
    .prepare(
      `SELECT c.*, p.name FROM contributions c
       JOIN memberships ms ON ms.id = c.member_id
       JOIN people p ON p.id = ms.person_id
       WHERE c.id = ? AND c.group_id = ?`
    )
    .get(req.params.id, req.session.groupId);
  if (!row) return res.status(404).json({ error: "Contribution not found" });
  if (row.voided) return res.status(400).json({ error: "This entry is already void." });
  if (row.confirmed && !["treasurer", "chairperson"].includes(req.actor.role)) {
    return res.status(403).json({
      error: "This entry was confirmed at a meeting. Only the treasurer or chairperson can void it."
    });
  }
  db.prepare(
    "UPDATE contributions SET voided = 1, void_reason = ?, voided_by = ? WHERE id = ?"
  ).run(reason, req.actor.name, row.id);
  audit(req, "contribution.voided", `${row.name}: KES ${row.amount} on ${row.date}. Reason: ${reason}`);
  res.json({ ok: true });
});

// Permanent removal: chairperson only
app.delete("/api/contributions/:id", need("remove"), (req, res) => {
  const row = db
    .prepare("SELECT * FROM contributions WHERE id = ? AND group_id = ?")
    .get(req.params.id, req.session.groupId);
  if (!row) return res.status(404).json({ error: "Contribution not found" });
  db.prepare("DELETE FROM contributions WHERE id = ?").run(row.id);
  audit(req, "contribution.deleted", `KES ${row.amount} on ${row.date}`);
  res.json({ ok: true });
});

// ---------- Totals (voided entries are left out) ----------
app.get("/api/totals", requireLogin, (req, res) => {
  const own = req.actor.role === "member";
  const params = [req.session.groupId];
  if (own) params.push(req.actor.membershipId);
  const rows = db
    .prepare(
      `SELECT ms.id, p.name,
              COALESCE(SUM(CASE WHEN c.voided = 0 THEN c.amount END), 0)
                - COALESCE((SELECT SUM(po.settled) FROM payouts po WHERE po.member_id = ms.id), 0) AS total,
              COALESCE(SUM(CASE WHEN c.voided = 0 THEN c.fee END), 0) AS fees
       FROM memberships ms
       JOIN people p ON p.id = ms.person_id
       LEFT JOIN contributions c ON c.member_id = ms.id AND c.group_id = ms.group_id
       WHERE ms.group_id = ? AND ms.status = 'active' ${own ? "AND ms.id = ?" : ""}
       GROUP BY ms.id
       ORDER BY p.name`
    )
    .all(...params);
  res.json(rows);
});

// ---------- M-Pesa fee calculator ----------
app.get("/api/fee", (req, res) => {
  const amount = Number(req.query.amount);
  if (!Number.isInteger(amount) || amount < 1 || amount > 250000) {
    return res
      .status(400)
      .json({ error: "Enter a whole amount from 1 to 250,000" });
  }
  const fee = feeFor(amount);
  res.json({ amount, fee, total: amount + fee });
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});