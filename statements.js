const PDFDocument = require("pdfkit");

module.exports = function (app, db, core, loansApi, exitsApi) {
  const { need, requireLogin } = core;
  const fmt = (n) => "KES " + Number(n).toLocaleString("en-US");
  const num = (n) => Number(n).toLocaleString("en-US");

  // ---------- Member statement ----------
  app.get("/api/statement/:id", requireLogin, (req, res) => {
    if (req.actor.role === "member" && req.actor.membershipId !== Number(req.params.id)) {
      return res.status(403).json({ error: "You can only view your own statement." });
    }

    const gid = req.session.groupId;
    const member = db
      .prepare(
        `SELECT ms.id, p.name, p.phone, c.name AS group_name
         FROM memberships ms
         JOIN people p ON p.id = ms.person_id
         JOIN chamas c ON c.id = ms.group_id
         WHERE ms.id = ? AND ms.group_id = ?`
      )
      .get(req.params.id, gid);
    if (!member) {
      return res.status(404).json({ error: "Member not found" });
    }

    const rows = db
      .prepare(
        `SELECT date, amount, fee, note, voided, void_reason
         FROM contributions WHERE member_id = ? AND group_id = ? ORDER BY date, id`
      )
      .all(member.id, gid);
    const loans = loansApi.loanSummaries(gid, member.id);

    const doc = new PDFDocument({ margin: 50 });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="statement-${member.id}.pdf"`);
    doc.pipe(res);

    doc.fontSize(20).fillColor("#151A56").text("Chama Ledger", 50, 50);
    doc
      .fontSize(12)
      .fillColor("black")
      .text(`Member statement - ${member.group_name}`, 50, 78);
    doc.fontSize(11)
      .text(`Name: ${member.name}`, 50, 105)
      .text(`Phone: ${member.phone}`, 50, 121)
      .text(`Printed: ${new Date().toLocaleDateString("en-GB")}`, 50, 137);

    // ----- Contributions -----
    let y = 175;
    const drawHeader = () => {
      doc.fontSize(10).fillColor("#151A56");
      doc.text("Date", 50, y, { width: 80 });
      doc.text("Note", 135, y, { width: 190 });
      doc.text("Amount", 330, y, { width: 90, align: "right" });
      doc.text("M-Pesa fee", 425, y, { width: 120, align: "right" });
      doc.moveTo(50, y + 15).lineTo(545, y + 15).stroke("#151A56");
      y += 22;
      doc.fillColor("black");
    };
    drawHeader();

    let totalAmount = 0;
    let totalFees = 0;
    rows.forEach((r) => {
      if (y > 730) {
        doc.addPage();
        y = 50;
        drawHeader();
      }
      if (!r.voided) {
        totalAmount += r.amount;
        totalFees += r.fee;
      }
      doc.fontSize(10).fillColor(r.voided ? "#999999" : "black");
      doc.text(r.date, 50, y, { width: 80 });
      doc.text(
        r.voided ? `VOID: ${r.void_reason || ""}` : r.note || "-",
        135, y, { width: 190 }
      );
      doc.text(fmt(r.amount), 330, y, { width: 90, align: "right" });
      doc.text(r.fee ? fmt(r.fee) : "-", 425, y, { width: 120, align: "right" });
      doc.fillColor("black");
      y += 18;
    });

    if (rows.length === 0) {
      doc.text("No contributions recorded yet.", 50, y);
      y += 18;
    }

    if (y > 700) {
      doc.addPage();
      y = 50;
    }
    doc.moveTo(50, y).lineTo(545, y).stroke("#151A56");
    y += 8;
    doc.fontSize(11).font("Helvetica-Bold");
    doc.text("Total contributed", 135, y, { width: 190 });
    doc.text(fmt(totalAmount), 330, y, { width: 90, align: "right" });
    doc.text(fmt(totalFees), 425, y, { width: 120, align: "right" });
    doc.font("Helvetica");
    y += 40;

    // ----- Loans -----
    if (y > 650) {
      doc.addPage();
      y = 50;
    }
    doc.fontSize(14).fillColor("#151A56").text("Loans", 50, y);
    y += 24;

    const drawLoanHeader = () => {
      doc.fontSize(9).fillColor("#151A56");
      doc.text("Issued", 50, y, { width: 70 });
      doc.text("Terms", 122, y, { width: 88 });
      doc.text("Borrowed", 212, y, { width: 68, align: "right" });
      doc.text("Interest", 284, y, { width: 64, align: "right" });
      doc.text("Repaid", 352, y, { width: 64, align: "right" });
      doc.text("Balance", 420, y, { width: 66, align: "right" });
      doc.text("Status", 492, y, { width: 53, align: "right" });
      doc.moveTo(50, y + 14).lineTo(545, y + 14).stroke("#151A56");
      y += 21;
      doc.fillColor("black");
    };

    if (loans.length === 0) {
      doc.fontSize(10).fillColor("black").text("No loans.", 50, y);
    } else {
      doc.fontSize(8).fillColor("black").text("Amounts in KES.", 50, y - 6);
      y += 8;
      drawLoanHeader();

      let sumBorrowed = 0;
      let sumInterest = 0;
      let sumRepaid = 0;
      let sumBalance = 0;
      loans.forEach((l) => {
        if (y > 730) {
          doc.addPage();
          y = 50;
          drawLoanHeader();
        }
        sumBorrowed += l.principal;
        sumInterest += l.interest_charged;
        sumRepaid += l.repaid;
        sumBalance += l.balance;
        doc.fontSize(9);
        doc.text(l.issue_date, 50, y, { width: 70 });
        doc.text(`${l.rate_percent}% x ${l.months} mo`, 122, y, { width: 88 });
        doc.text(num(l.principal), 212, y, { width: 68, align: "right" });
        doc.text(num(l.interest_charged), 284, y, { width: 64, align: "right" });
        doc.text(num(l.repaid), 352, y, { width: 64, align: "right" });
        doc.text(num(l.balance), 420, y, { width: 66, align: "right" });
        doc.text(l.status, 492, y, { width: 53, align: "right" });
        y += 18;
      });

      if (y > 730) {
        doc.addPage();
        y = 50;
      }
      doc.moveTo(50, y).lineTo(545, y).stroke("#151A56");
      y += 8;
      doc.fontSize(10).font("Helvetica-Bold");
      doc.text("Total", 50, y, { width: 160 });
      doc.text(num(sumBorrowed), 212, y, { width: 68, align: "right" });
      doc.text(num(sumInterest), 284, y, { width: 64, align: "right" });
      doc.text(num(sumRepaid), 352, y, { width: 64, align: "right" });
      doc.text(num(sumBalance), 420, y, { width: 66, align: "right" });
      doc.font("Helvetica");
      y += 24;

      doc.fontSize(10).font("Helvetica-Bold");
      doc.text(`Outstanding loan balance: ${fmt(sumBalance)}`, 50, y);
      doc.font("Helvetica");
    }

    y = exitsApi.drawSettlement(doc, y, member.id, gid);
    doc.end();
  });

  // ---------- Group statement ----------
  app.get("/api/group-statement", need("group_pdf"), (req, res) => {
    const gid = req.session.groupId;
    const chama = db.prepare("SELECT name FROM chamas WHERE id = ?").get(gid);

    const rows = db
      .prepare(
        `SELECT p.name, p.phone,
                COUNT(CASE WHEN c.voided = 0 THEN c.id END) AS payments,
                COALESCE(SUM(CASE WHEN c.voided = 0 THEN c.amount END), 0)
                  - COALESCE((SELECT SUM(po.settled) FROM payouts po WHERE po.member_id = ms.id), 0) AS total,
                COALESCE(SUM(CASE WHEN c.voided = 0 THEN c.fee END), 0) AS fees
         FROM memberships ms
         JOIN people p ON p.id = ms.person_id
         LEFT JOIN contributions c ON c.member_id = ms.id AND c.group_id = ms.group_id
         WHERE ms.group_id = ? AND ms.status = 'active'
         GROUP BY ms.id
         ORDER BY p.name`
      )
      .all(gid);

    const loanRows = loansApi.loanSummaries(gid);
    const perMember = {};
    loanRows.forEach((l) => {
      if (!perMember[l.member_id]) {
        perMember[l.member_id] = { name: l.name, count: 0, borrowed: 0, repaid: 0, balance: 0 };
      }
      const p = perMember[l.member_id];
      p.count += 1;
      p.borrowed += l.principal;
      p.repaid += l.repaid;
      p.balance += l.balance;
    });
    const loanSummary = Object.values(perMember).sort((a, b) => a.name.localeCompare(b.name));

    const doc = new PDFDocument({ margin: 50 });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'inline; filename="group-statement.pdf"');
    doc.pipe(res);

    doc.fontSize(20).fillColor("#151A56").text("Chama Ledger", 50, 50);
    doc.fontSize(12).fillColor("black").text(`Group statement - ${chama.name}`, 50, 78);
    doc.fontSize(11).text(`Printed: ${new Date().toLocaleDateString("en-GB")}`, 50, 105);

    // ----- Contributions -----
    let y = 145;
    const drawHeader = () => {
      doc.fontSize(10).fillColor("#151A56");
      doc.text("Member", 50, y, { width: 170 });
      doc.text("Phone", 225, y, { width: 90 });
      doc.text("Payments", 320, y, { width: 60, align: "right" });
      doc.text("Contributed", 385, y, { width: 80, align: "right" });
      doc.text("M-Pesa fees", 470, y, { width: 75, align: "right" });
      doc.moveTo(50, y + 15).lineTo(545, y + 15).stroke("#151A56");
      y += 22;
      doc.fillColor("black");
    };
    drawHeader();

    let sumPayments = 0;
    let sumTotal = 0;
    let sumFees = 0;
    rows.forEach((r) => {
      if (y > 730) {
        doc.addPage();
        y = 50;
        drawHeader();
      }
      sumPayments += r.payments;
      sumTotal += r.total;
      sumFees += r.fees;
      doc.fontSize(10);
      doc.text(r.name, 50, y, { width: 170 });
      doc.text(r.phone, 225, y, { width: 90 });
      doc.text(String(r.payments), 320, y, { width: 60, align: "right" });
      doc.text(fmt(r.total), 385, y, { width: 80, align: "right" });
      doc.text(r.fees ? fmt(r.fees) : "-", 470, y, { width: 75, align: "right" });
      y += 18;
    });

    if (rows.length === 0) {
      doc.fontSize(10).text("No members yet.", 50, y);
      y += 18;
    }

    if (y > 700) {
      doc.addPage();
      y = 50;
    }
    doc.moveTo(50, y).lineTo(545, y).stroke("#151A56");
    y += 8;
    doc.fontSize(11).font("Helvetica-Bold");
    doc.text("Group total", 50, y, { width: 170 });
    doc.text(String(sumPayments), 320, y, { width: 60, align: "right" });
    doc.text(fmt(sumTotal), 385, y, { width: 80, align: "right" });
    doc.text(fmt(sumFees), 470, y, { width: 75, align: "right" });
    doc.font("Helvetica");
    y += 40;

    // ----- Loans -----
    if (y > 650) {
      doc.addPage();
      y = 50;
    }
    doc.fontSize(14).fillColor("#151A56").text("Loans", 50, y);
    y += 24;

    const drawLoanHeader = () => {
      doc.fontSize(10).fillColor("#151A56");
      doc.text("Member", 50, y, { width: 170 });
      doc.text("Loans", 225, y, { width: 60, align: "right" });
      doc.text("Borrowed", 290, y, { width: 80, align: "right" });
      doc.text("Repaid", 375, y, { width: 80, align: "right" });
      doc.text("Balance", 460, y, { width: 85, align: "right" });
      doc.moveTo(50, y + 15).lineTo(545, y + 15).stroke("#151A56");
      y += 22;
      doc.fillColor("black");
    };

    if (loanSummary.length === 0) {
      doc.fontSize(10).fillColor("black").text("No loans.", 50, y);
    } else {
      drawLoanHeader();
      let gCount = 0;
      let gBorrowed = 0;
      let gRepaid = 0;
      let gBalance = 0;
      loanSummary.forEach((p) => {
        if (y > 730) {
          doc.addPage();
          y = 50;
          drawLoanHeader();
        }
        gCount += p.count;
        gBorrowed += p.borrowed;
        gRepaid += p.repaid;
        gBalance += p.balance;
        doc.fontSize(10);
        doc.text(p.name, 50, y, { width: 170 });
        doc.text(String(p.count), 225, y, { width: 60, align: "right" });
        doc.text(fmt(p.borrowed), 290, y, { width: 80, align: "right" });
        doc.text(fmt(p.repaid), 375, y, { width: 80, align: "right" });
        doc.text(fmt(p.balance), 460, y, { width: 85, align: "right" });
        y += 18;
      });

      if (y > 730) {
        doc.addPage();
        y = 50;
      }
      doc.moveTo(50, y).lineTo(545, y).stroke("#151A56");
      y += 8;
      doc.fontSize(11).font("Helvetica-Bold");
      doc.text("Total", 50, y, { width: 170 });
      doc.text(String(gCount), 225, y, { width: 60, align: "right" });
      doc.text(fmt(gBorrowed), 290, y, { width: 80, align: "right" });
      doc.text(fmt(gRepaid), 375, y, { width: 80, align: "right" });
      doc.text(fmt(gBalance), 460, y, { width: 85, align: "right" });
      doc.font("Helvetica");
    }

    doc.end();
  });
};