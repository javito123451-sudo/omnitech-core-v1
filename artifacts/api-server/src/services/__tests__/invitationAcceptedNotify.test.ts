import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { db, usersTable, orgMembersTable, notificationsTable, workNotifySettingsTable } from "@workspace/db";
import { notifyInvitationAccepted } from "../invitationAcceptedNotify";
import { createTempOrgs, deleteTempOrgs } from "../../test-utils/tempOrgs";

const hasRealDb = !process.env.DATABASE_URL?.includes("placeholder");
const sent: { chat_id: string; text: string }[] = [];

describe.skipIf(!hasRealDb)("aviso de invitación aceptada (Postgres real)", () => {
  let home = 0, paco = 0;
  beforeAll(async () => {
    process.env["TELEGRAM_BOT_TOKEN"] = "999999:" + "Z".repeat(35);
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/sendMessage")) sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true, result: {} }));
    });
    [home] = await createTempOrgs(1, "inv-accept") as [number];
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    [{ id: paco }] = await db.insert(usersTable).values({ clerkId: `inv-paco-${tag}`, email: `p-${tag}@t.test`, name: "Paco" }).returning({ id: usersTable.id }) as [{ id: number }];
    await db.insert(orgMembersTable).values({ orgId: home, userId: paco, role: "owner" });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await db.delete(notificationsTable).where(eq(notificationsTable.targetUserId, paco));
    await deleteTempOrgs([home]);
    await db.delete(usersTable).where(inArray(usersTable.id, [paco]));
  });

  it("deja la notificación en la campana del invitante", async () => {
    const r = await notifyInvitationAccepted({ invitedBy: paco, role: "owner", workspaceName: "Montajes Patricia", user: { name: "Patricia Ruiz", email: "patri@t.test" } });
    expect(r).toEqual({ bell: true, telegram: false });
    const [n] = await db.select().from(notificationsTable).where(and(eq(notificationsTable.targetUserId, paco), eq(notificationsTable.orgId, home)));
    expect(n).toMatchObject({ title: "Patricia Ruiz ya está dentro de Montajes Patricia", level: "success", link: "/control-center/invitations" });
    expect(n!.body).toContain("propietario/a");
  });

  it("si el responsable tiene Telegram vinculado, también le avisa por ahí", async () => {
    await db.insert(workNotifySettingsTable).values({ orgId: home, adminChatId: "555", adminLinkedAt: new Date() });
    const r = await notifyInvitationAccepted({ invitedBy: paco, role: "tecnico", workspaceName: "Montajes Patricia", user: { name: null, email: "javy@t.test" } });
    expect(r.telegram).toBe(true);
    expect(sent.at(-1)).toMatchObject({ chat_id: "555" });
    expect(sent.at(-1)!.text).toContain("javy@t.test");
  });

  it("sin invitante no hace nada", async () => {
    expect(await notifyInvitationAccepted({ invitedBy: null, role: "owner", workspaceName: "X", user: { name: "A", email: null } })).toEqual({ bell: false, telegram: false });
  });
});
