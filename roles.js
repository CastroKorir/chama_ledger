module.exports = function (app, db, core, exitsApi) {
  const { need, audit, mayApprove, PERMS } = core;
  const ROLES = ["member", "secretary", "treasurer", "chairperson", "auditor"];

  // Everything waiting for a decision, plus what is still unconfirmed
  app.get("/api/approvals", need("view"), (req, res) => {
    const gid = req.session.groupId;

    const loans = db
      .prepare(
        `SELECT l.id, l.principal, l.rate_percent, l.months, l.issue_date, l.note,
                l.proposed_by, l.proposed_by_name, p.name
         FROM loans l
         JOIN memberships ms ON ms.id = l.member_id
         JOIN people p ON p.id = ms.person_id
         WHERE l.group_id = ? AND l.status = 'pending'
         ORDER BY l.id`
      )
      .all(gid)
      .map((l) => ({
        ...l,
        can_approve: mayApprove(req, l.proposed_by),
        mine: l.proposed_by === req.actor.key
      }));

    const exits = db
      .prepare(
        `SELECT er.id, er.member_id, er.date, er.note, er.use_mpesa,
                er.proposed_by, er.proposed_by_name, p.name
         FROM exit_requests er
         JOIN memberships ms ON ms.id = er.member_id
         JOIN people p ON p.id = ms.person_id
         WHERE er.group_id = ? AND er.status = 'pending'
         ORDER BY er.id`
      )
      .all(gid)
      .map((e) => {
        const pl = exitsApi.plan(gid, e.member_id);
        return {
          ...e,
          savings: pl.savings,
          loan_deduction: pl.deduction,
          payout: pl.payout,
          still_owed: pl.stillOwed,
          can_approve: mayApprove(req, e.proposed_by),
          mine: e.proposed_by === req.actor.key
        };
      });

    const uc = db
      .prepare(
        "SELECT COUNT(*) AS n FROM contributions WHERE group_id = ? AND voided = 0 AND confirmed = 0"
      )
      .get(gid).n;
    const ur = db
      .prepare(
        `SELECT COUNT(*) AS n FROM repayments
         WHERE voided = 0 AND confirmed = 0
           AND loan_id IN (SELECT id FROM loans WHERE group_id = ?)`
      )
      .get(gid).n;

    res.json({ loans, exits, unconfirmed: { contributions: uc, repayments: ur } });
  });

  // Treasurer or chairperson confirms everything recorded so far
  app.post("/api/confirm", need("confirm"), (req, res) => {
    const gid = req.session.groupId;
    const c = db
      .prepare(
        "UPDATE contributions SET confirmed = 1 WHERE group_id = ? AND voided = 0 AND confirmed = 0"
      )
      .run(gid);
    const r = db
      .prepare(
        `UPDATE repayments SET confirmed = 1
         WHERE voided = 0 AND confirmed = 0
           AND loan_id IN (SELECT id FROM loans WHERE group_id = ?)`
      )
      .run(gid);
    audit(req, "records.confirmed", `${c.changes} contributions and ${r.changes} repayments confirmed`);
    res.json({ contributions: c.changes, repayments: r.changes });
  });

  // Chairperson assigns roles
  app.put("/api/members/:id/role", need("roles"), (req, res) => {
    const gid = req.session.groupId;
    const role = String(req.body.role || "");
    if (!ROLES.includes(role)) {
      return res.status(400).json({ error: "That is not a valid role." });
    }
    const ms = db
      .prepare(
        `SELECT ms.id, ms.role, p.name FROM memberships ms
         JOIN people p ON p.id = ms.person_id
         WHERE ms.id = ? AND ms.group_id = ? AND ms.status = 'active'`
      )
      .get(req.params.id, gid);
    if (!ms) return res.status(404).json({ error: "Member not found" });

    if (ms.role === "chairperson" && role !== "chairperson") {
      const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE group_id = ?").get(gid).n;
      const chairs = db
        .prepare(
          "SELECT COUNT(*) AS n FROM memberships WHERE group_id = ? AND status = 'active' AND role = 'chairperson'"
        )
        .get(gid).n;
      if (admins + chairs <= 1) {
        return res.status(400).json({ error: "A chama must keep at least one chairperson." });
      }
    }
    db.prepare("UPDATE memberships SET role = ? WHERE id = ?").run(role, ms.id);
    audit(req, "role.changed", `${ms.name}: ${ms.role} to ${role}`);
    res.json({ ok: true });
  });

  // The activity log
  app.get("/api/audit", need("audit"), (req, res) => {
    res.json(
      db
        .prepare(
          `SELECT actor_name, actor_role, action, detail, created_at
           FROM audit_log WHERE group_id = ? ORDER BY id DESC LIMIT 200`
        )
        .all(req.session.groupId)
    );
  });
};