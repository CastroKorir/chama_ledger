module.exports = function (app, db, core) {
  const { need, requireLogin, audit, mayApprove, addColumnIfMissing } = core;

  db.exec(`
    CREATE TABLE IF NOT EXISTS loans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      principal INTEGER NOT NULL,
      rate_percent REAL NOT NULL,
      months INTEGER NOT NULL,
      issue_date TEXT NOT NULL,
      note TEXT
    );

    CREATE TABLE IF NOT EXISTS repayments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      loan_id INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      date TEXT NOT NULL,
      note TEXT
    );
  `);

  addColumnIfMissing("loans", "group_id", "INTEGER");
  addColumnIfMissing("loans", "status", "TEXT NOT NULL DEFAULT 'approved'");
  addColumnIfMissing("loans", "proposed_by", "TEXT");
  addColumnIfMissing("loans", "proposed_by_name", "TEXT");
  addColumnIfMissing("loans", "approved_by_name", "TEXT");
  addColumnIfMissing("loans", "reject_reason", "TEXT");
  addColumnIfMissing("repayments", "voided", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("repayments", "void_reason", "TEXT");
  addColumnIfMissing("repayments", "voided_by", "TEXT");
  addColumnIfMissing("repayments", "recorded_by", "TEXT");
  // Repayments that already existed count as confirmed
  if (addColumnIfMissing("repayments", "confirmed", "INTEGER NOT NULL DEFAULT 0")) {
    db.exec("UPDATE repayments SET confirmed = 1");
  }
  db.exec(`
    UPDATE loans SET group_id = (SELECT MIN(id) FROM chamas) WHERE group_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_loans_group ON loans(group_id);
  `);

  const fmt = (n) => "KES " + Number(n).toLocaleString("en-US");

  function addMonths(dateStr, m) {
    const d = new Date(dateStr + "T00:00:00Z");
    d.setUTCMonth(d.getUTCMonth() + m);
    return d.toISOString().slice(0, 10);
  }

  // Interest charged, amount repaid and balance today (reps must not be voided)
  function calculate(loan, reps) {
    let principalOut = loan.principal;
    let interestDue = 0;
    let interestCharged = 0;
    let repaid = 0;
    let i = 0;

    function applyUpTo(limit) {
      while (i < reps.length && (limit === null || reps[i].date < limit)) {
        let pay = reps[i].amount;
        repaid += pay;
        const toInterest = Math.min(pay, interestDue);
        interestDue -= toInterest;
        pay -= toInterest;
        principalOut -= Math.min(pay, principalOut);
        i++;
      }
    }

    const t = core.today();
    for (let m = 1; m <= loan.months; m++) {
      const checkpoint = addMonths(loan.issue_date, m);
      if (checkpoint > t) break;
      applyUpTo(checkpoint);
      const interest = Math.round((principalOut * loan.rate_percent) / 100);
      interestDue += interest;
      interestCharged += interest;
    }
    applyUpTo(null);

    return { interest_charged: interestCharged, repaid, balance: principalOut + interestDue };
  }

  // Approved loans of one chama. Pass a member id for just that member.
  function loanSummaries(groupId, memberId, newestFirst) {
    const params = [groupId];
    let extra = "";
    if (memberId) {
      extra = "AND l.member_id = ?";
      params.push(memberId);
    }
    const order = newestFirst
      ? "ORDER BY l.issue_date DESC, l.id DESC"
      : "ORDER BY p.name, l.issue_date, l.id";
    const loans = db
      .prepare(
        `SELECT l.*, p.name
         FROM loans l
         JOIN memberships ms ON ms.id = l.member_id
         JOIN people p ON p.id = ms.person_id
         WHERE l.group_id = ? AND l.status = 'approved' ${extra}
         ${order}`
      )
      .all(...params);
    const allReps = db
      .prepare(
        `SELECT r.* FROM repayments r
         JOIN loans l ON l.id = r.loan_id
         WHERE l.group_id = ?
         ORDER BY r.date, r.id`
      )
      .all(groupId);

    return loans.map((l) => {
      const reps = allReps.filter((r) => r.loan_id === l.id);
      const calc = calculate(l, reps.filter((r) => !r.voided));
      return {
        ...l,
        ...calc,
        repayments: reps,
        status: calc.balance === 0 ? "Cleared" : "Open"
      };
    });
  }

  app.get("/api/loans", requireLogin, (req, res) => {
    const memberId = req.actor.role === "member" ? req.actor.membershipId : null;
    res.json(loanSummaries(req.session.groupId, memberId, true));
  });

  // Propose a loan. It is approved straight away only if this person
  // is allowed to approve it themselves; otherwise it waits.
  app.post("/api/loans", need("propose"), (req, res) => {
    const gid = req.session.groupId;
    const { member_id, principal, rate_percent, months, issue_date, note } = req.body;
    if (
      !member_id ||
      !Number.isInteger(principal) || principal <= 0 ||
      typeof rate_percent !== "number" || rate_percent < 0 || rate_percent > 100 ||
      !Number.isInteger(months) || months < 1 || months > 60 ||
      !issue_date
    ) {
      return res.status(400).json({
        error:
          "Member, a whole positive amount, a rate from 0 to 100, months from 1 to 60 and a date are required."
      });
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
    const result = db
      .prepare(
        `INSERT INTO loans (member_id, group_id, principal, rate_percent, months, issue_date, note,
                            status, proposed_by, proposed_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(ms.id, gid, principal, rate_percent, months, issue_date, note || "",
           req.actor.key, req.actor.name);
    const id = result.lastInsertRowid;
    audit(req, "loan.proposed", `${ms.name}: ${fmt(principal)} at ${rate_percent}% for ${months} months`);

    if (mayApprove(req, req.actor.key)) {
      db.prepare("UPDATE loans SET status = 'approved', approved_by_name = ? WHERE id = ?")
        .run(req.actor.name, id);
      audit(req, "loan.approved", `${ms.name}: ${fmt(principal)}`);
      return res.status(201).json({ id, status: "approved" });
    }
    res.status(201).json({ id, status: "pending" });
  });

  app.post("/api/loans/:id/approve", need("approve"), (req, res) => {
    const loan = db
      .prepare(
        `SELECT l.*, p.name, ms.status AS member_status FROM loans l
         JOIN memberships ms ON ms.id = l.member_id
         JOIN people p ON p.id = ms.person_id
         WHERE l.id = ? AND l.group_id = ?`
      )
      .get(req.params.id, req.session.groupId);
    if (!loan) return res.status(404).json({ error: "Loan not found." });
    if (loan.status !== "pending") {
      return res.status(400).json({ error: "This loan is not waiting for approval." });
    }
    if (!mayApprove(req, loan.proposed_by)) {
      return res.status(403).json({ error: "A different official must approve this loan." });
    }
    if (loan.member_status !== "active") {
      return res.status(400).json({ error: "This member is no longer active." });
    }
    db.prepare("UPDATE loans SET status = 'approved', approved_by_name = ? WHERE id = ?")
      .run(req.actor.name, loan.id);
    audit(req, "loan.approved", `${loan.name}: ${fmt(loan.principal)} (proposed by ${loan.proposed_by_name})`);
    res.json({ ok: true });
  });

  // Reject a proposal, or withdraw your own
  app.post("/api/loans/:id/reject", requireLogin, (req, res) => {
    const loan = db
      .prepare(
        `SELECT l.*, p.name FROM loans l
         JOIN memberships ms ON ms.id = l.member_id
         JOIN people p ON p.id = ms.person_id
         WHERE l.id = ? AND l.group_id = ?`
      )
      .get(req.params.id, req.session.groupId);
    if (!loan) return res.status(404).json({ error: "Loan not found." });
    if (loan.status !== "pending") {
      return res.status(400).json({ error: "This loan is not waiting for approval." });
    }
    const allowed =
      core.PERMS[req.actor.role].includes("approve") || loan.proposed_by === req.actor.key;
    if (!allowed) {
      return res.status(403).json({ error: "Your role is not allowed to do this." });
    }
    const reason = String(req.body.reason || "").trim().slice(0, 200);
    db.prepare("UPDATE loans SET status = 'rejected', reject_reason = ? WHERE id = ?")
      .run(reason, loan.id);
    audit(req, "loan.rejected", `${loan.name}: ${fmt(loan.principal)}. ${reason}`);
    res.json({ ok: true });
  });

  // Permanent removal: chairperson only, and only if no repayments exist
  app.delete("/api/loans/:id", need("remove"), (req, res) => {
    const loan = db
      .prepare("SELECT * FROM loans WHERE id = ? AND group_id = ?")
      .get(req.params.id, req.session.groupId);
    if (!loan) return res.status(404).json({ error: "Loan not found." });
    const used = db
      .prepare("SELECT COUNT(*) AS n FROM repayments WHERE loan_id = ?")
      .get(loan.id);
    if (used.n > 0) {
      return res
        .status(400)
        .json({ error: "This loan has repayments and cannot be deleted." });
    }
    db.prepare("DELETE FROM loans WHERE id = ?").run(loan.id);
    audit(req, "loan.deleted", fmt(loan.principal));
    res.json({ ok: true });
  });

  // ---------- Repayments ----------
  app.post("/api/repayments", need("record"), (req, res) => {
    const { loan_id, amount, date, note } = req.body;
    if (!loan_id || !Number.isInteger(amount) || amount <= 0 || !date) {
      return res
        .status(400)
        .json({ error: "Loan, a whole positive amount and a date are required." });
    }
    const loan = db
      .prepare("SELECT * FROM loans WHERE id = ? AND group_id = ? AND status = 'approved'")
      .get(loan_id, req.session.groupId);
    if (!loan) {
      return res.status(404).json({ error: "Loan not found." });
    }
    if (date < loan.issue_date) {
      return res
        .status(400)
        .json({ error: "A repayment cannot be dated before the loan was issued." });
    }
    const reps = db
      .prepare("SELECT * FROM repayments WHERE loan_id = ? AND voided = 0 ORDER BY date, id")
      .all(loan.id);
    const { balance } = calculate(loan, reps);
    if (balance === 0) {
      return res.status(400).json({ error: "This loan is already cleared." });
    }
    if (amount > balance) {
      return res.status(400).json({
        error: `That is more than the balance of KES ${balance.toLocaleString("en-US")}.`
      });
    }
    const result = db
      .prepare(
        "INSERT INTO repayments (loan_id, amount, date, note, recorded_by) VALUES (?, ?, ?, ?, ?)"
      )
      .run(loan.id, amount, date, note || "", req.actor.name);
    audit(req, "repayment.recorded", `${fmt(amount)} on ${date} (loan ${fmt(loan.principal)})`);
    res.status(201).json({ id: result.lastInsertRowid });
  });

  app.post("/api/repayments/:id/void", need("void"), (req, res) => {
    const reason = String(req.body.reason || "").trim().slice(0, 200);
    if (!reason) {
      return res.status(400).json({ error: "A reason is required to void an entry." });
    }
    const row = db
      .prepare(
        `SELECT r.* FROM repayments r
         JOIN loans l ON l.id = r.loan_id
         WHERE r.id = ? AND l.group_id = ?`
      )
      .get(req.params.id, req.session.groupId);
    if (!row) return res.status(404).json({ error: "Repayment not found." });
    if (row.voided) return res.status(400).json({ error: "This entry is already void." });
    if (row.note === "Deducted from exit payout") {
      return res.status(400).json({ error: "An exit deduction cannot be voided." });
    }
    if (row.confirmed && !["treasurer", "chairperson"].includes(req.actor.role)) {
      return res.status(403).json({
        error: "This entry was confirmed at a meeting. Only the treasurer or chairperson can void it."
      });
    }
    db.prepare(
      "UPDATE repayments SET voided = 1, void_reason = ?, voided_by = ? WHERE id = ?"
    ).run(reason, req.actor.name, row.id);
    audit(req, "repayment.voided", `${fmt(row.amount)} on ${row.date}. Reason: ${reason}`);
    res.json({ ok: true });
  });

  app.delete("/api/repayments/:id", need("remove"), (req, res) => {
    const row = db
      .prepare(
        `SELECT r.* FROM repayments r JOIN loans l ON l.id = r.loan_id
         WHERE r.id = ? AND l.group_id = ?`
      )
      .get(req.params.id, req.session.groupId);
    if (!row) return res.status(404).json({ error: "Repayment not found." });
    db.prepare("DELETE FROM repayments WHERE id = ?").run(row.id);
    audit(req, "repayment.deleted", `${fmt(row.amount)} on ${row.date}`);
    res.json({ ok: true });
  });

  return { loanSummaries, calculate };
};