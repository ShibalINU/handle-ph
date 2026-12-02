// Supabase Edge Function: send-push
// Sends a phone/browser push when a notification or a chat message is created.
// Paste this whole file into: Supabase > Edge Functions > Deploy a new function (via Editor), name it "send-push".
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SERVICE_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const WEBHOOK_SECRET = Deno.env.get("WEBHOOK_SECRET")!;

webpush.setVapidDetails(
  Deno.env.get("VAPID_SUBJECT") ?? "mailto:admin@example.com",
  Deno.env.get("VAPID_PUBLIC_KEY")!,
  Deno.env.get("VAPID_PRIVATE_KEY")!,
);

const admin = createClient(SUPABASE_URL, SERVICE_KEY);
const done = (msg = "ok", status = 200) => new Response(msg, { status });

Deno.serve(async (req) => {
  if (req.headers.get("x-webhook-secret") !== WEBHOOK_SECRET) return done("forbidden", 403);

  const body = await req.json().catch(() => null);
  const rec = body && body.record;
  if (!rec) return done("no record");

  let userId: string | null = null;
  let title = "Handle.ph";
  let text = "";

  if (body.table === "notifications") {
    userId = rec.user_id;
    title = rec.title;
    text = rec.body ?? "";
  } else if (body.table === "messages") {
    if (rec.kind === "system") return done("skip system message");
    const { data: t } = await admin
      .from("threads").select("customer_id, worker_id").eq("id", rec.thread_id).single();
    if (!t) return done("no thread");
    userId = rec.sender_id === t.customer_id ? t.worker_id : t.customer_id;
    const { data: sender } = await admin.from("profiles").select("name").eq("id", rec.sender_id).single();
    title = "New message from " + (sender?.name ?? "Handle.ph");
    text = String(rec.body ?? "").slice(0, 120);
  } else {
    return done("ignored");
  }
  if (!userId) return done("no user");

  const { data: subs } = await admin.from("push_subscriptions").select("*").eq("user_id", userId);
  const payload = JSON.stringify({ title, body: text, url: "./", tag: body.table + ":" + (rec.id ?? "") });

  await Promise.all((subs ?? []).map(async (s) => {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        payload,
      );
    } catch (e) {
      // phone uninstalled the app or revoked permission: forget it
      if (e.statusCode === 404 || e.statusCode === 410) {
        await admin.from("push_subscriptions").delete().eq("id", s.id);
      }
    }
  }));

  return done("sent");
});
