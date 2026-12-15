import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { adminId, asMember, asService, createPreviewDatabase, operatorId, receiveScenario, viewerId } from "../scripts/lead-preview/database.ts";
import { reviewNote } from "../src/incoming-leads/commercial-review.ts";

test("manual inbound Composer preserves evidence, permissions and one review-only draft", async () => {
  const db = await createPreviewDatabase();
  try {
    for (const migration of [
      "20260819000002_ai_sales_team_mvp.sql",
      "20260819000003_ai_outreach_follow_up.sql",
      "20260822000001_ai_outreach_composer_v1.sql",
      "20261215183000_manual_inbound_composer.sql",
    ]) {
      await db.exec((await readFile(`supabase/migrations/${migration}`, "utf8")).replaceAll("\r\n", "\n"));
    }
    const { lead_id: leadId, submission_id: submissionId } = await receiveScenario(db);
    const update = (actor: string, action: string, input: object) => asMember(db, actor, (tx) =>
      tx.query("select public.update_incoming_lead($1,$2,$3::jsonb)", [leadId, action, JSON.stringify(input)]));
    const sql = "select public.save_manual_inbound_composer($1,$2,$3,$4::jsonb) as receipt";
    const command = (actor: string, action: string, input: object) => asService(db, async (tx) => {
      await tx.exec("set local role service_role");
      return tx.query<{ receipt: { draftId: string; versionId: string } }>(sql, [actor, leadId, action, JSON.stringify(input)]);
    });
    const text = { subject: "Demo scope", body: "Synthetic internal draft content." };
    await assert.rejects(asMember(db, operatorId, (tx) =>
      tx.query(sql, [operatorId, leadId, "create", JSON.stringify(text)])), /permission denied/);
    await assert.rejects(command(viewerId, "create", text), /OPERATOR_REQUIRED/);
    await assert.rejects(command(operatorId, "create", text), /CASE_NOT_ELIGIBLE/);
    await update(adminId, "SET_WORK_PLAN", {
      ownerId: operatorId, nextAction: "Review demo evidence", followUpAt: "2030-01-01T09:00:00Z",
    });
    await assert.rejects(command(operatorId, "create", text), /ACCEPTED_PLAN_REQUIRED/);
    const plan = await db.query<{ id: string }>("select id from incoming_lead_changes where incoming_lead_id=$1 and action='SET_WORK_PLAN'", [leadId]);
    await update(operatorId, "ADD_NOTE", { note: reviewNote(plan.rows[0].id, "Accepted", "Synthetic plan accepted") });

    await db.query(
      "insert into outreach_suppressions(account_id,reason) select account_id,'DO_NOT_CONTACT' from incoming_leads where id=$1",
      [leadId],
    );
    await assert.rejects(command(operatorId, "create", text), /CASE_NOT_ELIGIBLE/);
    await db.exec("update outreach_suppressions set active=false");

    const first = (await command(operatorId, "create", text)).rows[0].receipt;
    assert.deepEqual((await command(operatorId, "create", text)).rows[0].receipt, first);
    await assert.rejects(command(operatorId, "create", { ...text, body: "Different draft" }), /ALREADY_EXISTS/);
    await assert.rejects(command(adminId, "RATE", { versionId: first.versionId, note: "Wrong owner" }), /CASE_NOT_ELIGIBLE/);
    await assert.rejects(command(operatorId, "APPROVE", { versionId: first.versionId, note: "Invalid action" }), /ACTION_INVALID/);
    await assert.rejects(asMember(db, operatorId, (tx) => tx.query(
      "insert into ai_outreach_draft_reviews(draft_version_id,action,created_by) values($1,'APPROVE',$2)",
      [first.versionId, operatorId],
    )), /row-level security/);
    const feedback = { versionId: first.versionId, note: "Synthetic feedback retained" };
    await command(operatorId, "RATE", feedback);
    await command(operatorId, "RATE", feedback);

    const revision = (await command(operatorId, "edit", { ...text, body: "Revised synthetic text.", versionId: first.versionId })).rows[0].receipt;
    assert.equal(revision.draftId, first.draftId);
    assert.notEqual(revision.versionId, first.versionId);
    await assert.rejects(command(operatorId, "edit", { ...text, versionId: first.versionId }), /VERSION_CHANGED/);
    await assert.rejects(command(operatorId, "RATE", feedback), /REVIEW_INVALID/);
    assert.deepEqual((await command(operatorId, "create", text)).rows[0].receipt, first);

    const persisted = await db.query(
      `select d.status,d.stop_state,d.recipient_email,d.evidence_snapshot->0->>'id' as submission_id,
      v.source_kind,v.model_status,v.revision_number,(select count(*)::int from ai_outreach_draft_reviews) as reviews,
      (select count(*)::int from outreach_messages) as messages,
      (select count(*)::int from outreach_sequences) as sequences
      from ai_outreach_drafts d join ai_outreach_draft_versions v on v.draft_id=d.id where d.incoming_lead_id=$1 order by v.revision_number`,
      [leadId],
    );
    assert.deepEqual(persisted.rows, [0, 1].map((revision_number) => ({
      status: "BLOCKED", stop_state: "BLOCKED", recipient_email: null, submission_id: submissionId,
      source_kind: "HUMAN_EDIT", model_status: "HUMAN_REVIEW_REQUIRED", revision_number, reviews: 1, messages: 0, sequences: 0,
    })));
  } finally {
    await db.close();
  }
});
