module.exports = function (app, db, core, loansApi) {
  const { need, requireLogin, audit, mayApprove, feeFor, today } = core;

  db.exec(`
    CREATE TABLE IF NOT EXISTS payouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      settled INTEGER NOT NULL,
      loan_deduction INTEGER NOT NULL,
      amount_paid INTEGER NOT NULL,
      still_owed INTEGER NOT NULL,
      fee INTEGER NOT NULL DEFAULT 0,
      date TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_payouts_member ON payouts(member_id);

    CREATE TABLE IF NOT EXISTS exit_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      note TEXT,
      use_mpesa INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      proposed_by TEXT,
      proposed_by_name TEXT,
      decided_by_name TEXT,
      reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const fmt = (n) => "KES " + Number(n).toLocaleString("en-US");

  function findMember(gid, id) {
    return db
      .prepare(
        `SELECT ms.id, ms.status, p.name
         FROM memberships ms JOIN people p ON p.id = ms.person_id
         WHERE ms.id = ? AND ms.group_id = ?`
      )
      .get(id, gid);
  }

  // Contributions paid in (not voided), minus what was settled in earlier exits
  function heldSavings(gid, memberId) {
    const paidIn = db
      .prepare(
        "SELECT COALESCE(SUM(amount), 0) AS t FROM contributions WHERE member_id = ? AND group_id = ? AND voided = 0"
      )
      .get(memberId, gid).t;
    const settled = db
      .prepare(
        "SELECT COALESCE(SUM(settled), 0) AS t FROM payouts WHERE member_id = ? AND group_id = ?"
      )
      .get(memberId, gid).t;
    return Math.max(0, paidIn - settled);
  }

  function plan(gid, memberId) {
    const savings = heldSavings(gid, memberId);
    const openLoans = loansApi
      .loanSummaries(gid, memberId)
      .filter((l) => l.balance > 0)
      .sort((a, b) =>
        a.issue_date < b.issue_date ? -1 : a.issue_date > b.issue_date ? 1 : a.id - b.id
      );
    const loanBalance = openLoans.reduce((s, l) => s + l.balance, 0);
    const deduction = Math.min(savings, loanBalance);
    const payout = savings - deduction;
    const stillOwed = loanBalance - deduction;

    let left = deduction;
    const deductions = [];
    openLoans.forEach((l) => {
      if (left <= 0) return;
      const amount = Math.min(l.balance, left);
      deductions.push({ loan: l, amount });
      left -= amount;
    });

    return { savings, loanBalance, deduction, payout, stillOwed, deductions };
  }

  // Carries out an approved exit. Throws "CHANGED" or "TOOBIG" if it cannot.
  function executeExit(gid, ms, date, note, useMpesa, expected) {
    return db.transaction(() => {
      const p = plan(gid, ms.id);
      if (expected !== undefined && expected !== null && Number(expected) !== p.payout) {
        throw new Error("CHANGED");
      }
      let fee = 0;
      if (useMpesa && p.payout > 0) {
        if (p.payout > 250000) throw new Error("TOOBIG");
        fee = feeFor(p.payout);
      }

      const addRepayment = db.prepare(
        "INSERT INTO repayments (loan_id, amount, date, note, confirmed) VALUES (?, ?, ?, ?, 1)"
      );
      const t = today();
      p.deductions.forEach((d) => {
        const repDate = d.loan.issue_date > t ? d.loan.issue_date : t;
        addRepayment.run(d.loan.id, d.amount, repDate, "Deducted from exit payout");
      });

      db.prepare(
        `INSERT INTO payouts
         (group_id, member_id, settled, loan_deduction, amount_paid, still_owed, fee, date, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(gid, ms.id, p.savings, p.deduction, p.payout, p.stillOwed, fee, date, note || "");

      db.prepare("UPDATE memberships SET status = 'exited', exit_date = ? WHERE id = ?")
        .run(date, ms.id);

      return {
        amount_paid: p.payout,
        loan_deduction: p.deduction,
        still_owed: p.stillOwed,
        fee
      };
    })();
  }

  function exitError(e, res) {
    if (e.message === "CHANGED") {
      return res.status(409).json({ error: "The figures changed. Please open the exit again." });
    }
    if (e.message === "TOOBIG") {
      return res.status(400).json({
        error:
          "M-Pesa allows at most KES 250,000 per transaction. Untick M-Pesa and record the payout another way."
      });
    }
    throw e;
  }

  app.get("/api/members/:id/exit-preview", need("propose"), (req, res) => {
    const gid = req.session.groupId;
    const ms = findMember(gid, req.params.id);
    if (!ms) return res.status(404).json({ error: "Member not found" });
    if (ms.status !== "active") {
      return res.status(400).json({ error: "This member has already exited." });
    }
    const p = plan(gid, ms.id);
    res.json({
      name: ms.name,
      savings: p.savings,
      loanBalance: p.loanBalance,
      deduction: p.deduction,
      payout: p.payout,
      stillOwed: p.stillOwed
    });
  });

  // Propose an exit. It happens now only if this person may approve it themselves.
  app.post("/api/members/:id/exit", need("propose"), (req, res) => {
    const gid = req.session.groupId;
    const ms = findMember(gid, req.params.id);
    if (!ms) return res.status(404).json({ error: "Member not found" });
    if (ms.status !== "active") {
      return res.status(400).json({ error: "This member has already exited." });
    }
    const date = String(req.body.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: "A valid date is required." });
    }
    if (date > today()) {
      return res.status(400).json({ error: "The exit date cannot be in the future." });
    }
    const note = String(req.body.note || "").trim().slice(0, 200);
    const useMpesa = Boolean(req.body.use_mpesa);

    const pending = db
      .prepare("SELECT id FROM exit_requests WHERE member_id = ? AND status = 'pending'")
      .get(ms.id);
    if (pending) {
      return res
        .status(400)
        .json({ error: "There is already an exit waiting for approval for this member." });
    }

    const r = db
      .prepare(
        `INSERT INTO exit_requests (group_id, member_id, date, note, use_mpesa, proposed_by, proposed_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(gid, ms.id, date, note, useMpesa ? 1 : 0, req.actor.key, req.actor.name);
    audit(req, "exit.proposed", ms.name);

    if (!mayApprove(req, req.actor.key)) {
      return res.status(202).json({ pending: true });
    }

    let outcome;
    try {
      outcome = executeExit(gid, ms, date, note, useMpesa, req.body.expected_payout);
    } catch (e) {
      db.prepare("DELETE FROM exit_requests WHERE id = ?").run(r.lastInsertRowid);
      return exitError(e, res);
    }
    db.prepare("UPDATE exit_requests SET status = 'approved', decided_by_name = ? WHERE id = ?")
      .run(req.actor.name, r.lastInsertRowid);
    audit(req, "exit.approved", `${ms.name}: paid out ${fmt(outcome.amount_paid)}`);
    res.json({ ...outcome, pending: false });
  });

  app.post("/api/exit-requests/:id/approve", need("approve"), (req, res) => {
    const gid = req.session.groupId;
    const er = db
      .prepare("SELECT * FROM exit_requests WHERE id = ? AND group_id = ?")
      .get(req.params.id, gid);
    if (!er) return res.status(404).json({ error: "Request not found." });
    if (er.status !== "pending") {
      return res.status(400).json({ error: "This request is not waiting for approval." });
    }
    if (!mayApprove(req, er.proposed_by)) {
      return res.status(403).json({ error: "A different official must approve this exit." });
    }
    const ms = findMember(gid, er.member_id);
    if (!ms || ms.status !== "active") {
      return res.status(400).json({ error: "This member is no longer active." });
    }
    let outcome;
    try {
      outcome = executeExit(gid, ms, er.date, er.note, Boolean(er.use_mpesa), req.body.expected_payout);
    } catch (e) {
      return exitError(e, res);
    }
    db.prepare("UPDATE exit_requests SET status = 'approved', decided_by_name = ? WHERE id = ?")
      .run(req.actor.name, er.id);
    audit(req, "exit.approved", `${ms.name}: paid out ${fmt(outcome.amount_paid)} (proposed by ${er.proposed_by_name})`);
    res.json(outcome);
  });

  app.post("/api/exit-requests/:id/reject", requireLogin, (req, res) => {
    const er = db
      .prepare("SELECT * FROM exit_requests WHERE id = ? AND group_id = ?")
      .get(req.params.id, req.session.groupId);
    if (!er) return res.status(404).json({ error: "Request not found." });
    if (er.status !== "pending") {
      return res.status(400).json({ error: "This request is not waiting for approval." });
    }
    const allowed =
      core.PERMS[req.actor.role].includes("approve") || er.proposed_by === req.actor.key;
    if (!allowed) {
      return res.status(403).json({ error: "Your role is not allowed to do this." });
    }
    const reason = String(req.body.reason || "").trim().slice(0, 200);
    const ms = findMember(req.session.groupId, er.member_id);
    db.prepare(
      "UPDATE exit_requests SET status = 'rejected', decided_by_name = ?, reason = ? WHERE id = ?"
    ).run(req.actor.name, reason, er.id);
    audit(req, "exit.rejected", `${ms ? ms.name : "member"}. ${reason}`);
    res.json({ ok: true });
  });

  app.post("/api/members/:id/reinstate", need("approve"), (req, res) => {
    const ms = findMember(req.session.groupId, req.params.id);
    if (!ms) return res.status(404).json({ error: "Member not found" });
    if (ms.status !== "exited") {
      return res.status(400).json({ error: "This member is not exited." });
    }
    db.prepare("UPDATE memberships SET status = 'active', exit_date = NULL WHERE id = ?")
      .run(ms.id);
    audit(req, "member.reinstated", ms.name);
    res.json({ ok: true });
  });

  app.get("/api/exited", need("view"), (req, res) => {
    const gid = req.session.groupId;
    const rows = db
      .prepare(
        `SELECT ms.id, p.name, p.phone, ms.exit_date
         FROM memberships ms JOIN people p ON p.id = ms.person_id
         WHERE ms.group_id = ? AND ms.status = 'exited'
         ORDER BY ms.exit_date DESC, p.name`
      )
      .all(gid);
    const latest = db.prepare(
      "SELECT * FROM payouts WHERE member_id = ? AND group_id = ? ORDER BY id DESC LIMIT 1"
    );
    res.json(
      rows.map((r) => {
        const po = latest.get(r.id, gid);
        const owedNow = loansApi
          .loanSummaries(gid, r.id)
          .reduce((s, l) => s + l.balance, 0);
        return {
          ...r,
          amount_paid: po ? po.amount_paid : 0,
          loan_deduction: po ? po.loan_deduction : 0,
          owed_now: owedNow
        };
      })
    );
  });

  // Adds the "Exit settlement" section to a member's PDF. Returns the new y.
  function drawSettlement(doc, y, memberId, gid) {
    const ms = db
      .prepare("SELECT status FROM memberships WHERE id = ? AND group_id = ?")
      .get(memberId, gid);
    const rows = db
      .prepare("SELECT * FROM payouts WHERE member_id = ? AND group_id = ? ORDER BY id")
      .all(memberId, gid);
    if (!ms || rows.length === 0) return y;

    y += 30;
    if (y > 600) {
      doc.addPage();
      y = 50;
    }
    doc.fontSize(14).font("Helvetica").fillColor("#151A56").text("Exit settlement", 50, y);
    y += 24;

    rows.forEach((r) => {
      const lines = [
        ["Date", r.date],
        ["Contributions settled", fmt(r.settled)],
        ["Less: loan balance deducted", fmt(r.loan_deduction)],
        ["Paid out to member", fmt(r.amount_paid)]
      ];
      if (r.fee) lines.push(["M-Pesa fee (paid by the group)", fmt(r.fee)]);
      lines.push(["Still owed at exit", fmt(r.still_owed)]);

      lines.forEach(([label, value]) => {
        if (y > 740) {
          doc.addPage();
          y = 50;
        }
        doc.fontSize(10).font("Helvetica").fillColor("black");
        doc.text(label, 50, y, { width: 230 });
        doc.text(value, 285, y, { width: 150, align: "right" });
        y += 16;
      });
      if (r.note) {
        if (y > 740) {
          doc.addPage();
          y = 50;
        }
        doc.fontSize(10).text(`Note: ${r.note}`, 50, y, { width: 480 });
        y += 16;
      }
      y += 10;
    });

    if (ms.status === "exited") {
      const owed = loansApi
        .loanSummaries(gid, memberId)
        .reduce((s, l) => s + l.balance, 0);
      if (y > 720) {
        doc.addPage();
        y = 50;
      }
      doc.moveTo(50, y).lineTo(545, y).stroke("#151A56");
      y += 8;
      doc.fontSize(11).font("Helvetica-Bold").fillColor("black");
      doc.text(
        owed > 0
          ? `Account closed. Amount still owed: ${fmt(owed)}`
          : "SETTLED: all contributions returned and no loans owing.",
        50,
        y
      );
      doc.font("Helvetica");
      y += 20;
    }
    return y;
  }

  return { drawSettlement, plan };
};