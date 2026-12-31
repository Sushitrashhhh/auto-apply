import type { NextRequest } from "next/server";
import { loadDeprecatedEmails } from "@/lib/email-deprecation";
import { isOutreachDryRun, isOutreachEnabled } from "@/lib/outreach-guard";
import { prisma } from "@/lib/prisma";
import {
  renderTailoredResumePdf,
  sendOutreachEmail,
} from "@/lib/gmail-sender";
import type { TailoredResumeData } from "@/lib/resume-pdf";
import { validateTailoredResume } from "@/lib/resume-validator";

const DAILY_SAFE_CAP = Math.min(Number(process.env.OUTREACH_DAILY_CAP ?? "20") || 20, 30);

export async function POST(request: NextRequest) {
  try {
    if (!isOutreachEnabled()) {
      return Response.json(
        { error: "Outbound emails are disabled by global kill switch (OUTREACH_ENABLED=false)." },
        { status: 503 }
      );
    }
    if (isOutreachDryRun()) {
      return Response.json(
        { error: "Outbound emails are disabled while OUTREACH_DRY_RUN=true." },
        { status: 409 }
      );
    }

    const body = (await request.json().catch(() => ({}))) as { id?: string };
    if (!body.id) {
      return Response.json({ error: "Missing application id" }, { status: 400 });
    }

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const sentToday = await prisma.outreachApplication.count({
      where: {
        status: { in: ["sent", "replied"] },
        sentAt: { gte: startOfDay },
      },
    });
    if (sentToday >= DAILY_SAFE_CAP) {
      return Response.json(
        { error: `Daily safe cap (${DAILY_SAFE_CAP}/day) reached.` },
        { status: 429 }
      );
    }

    const [app, profile] = await Promise.all([
      prisma.outreachApplication.findUnique({ where: { id: body.id } }),
      prisma.masterProfile.findUnique({ where: { id: "default" } }),
    ]);

    if (!app || !profile) {
      return Response.json({ error: "Application or MasterProfile not found" }, { status: 404 });
    }

    await loadDeprecatedEmails();

    const rawTailored = app.tailoredResumeJson as unknown as TailoredResumeData;
    const tailored = validateTailoredResume(profile, rawTailored).sanitized;
    const { pdfBuffer } = await renderTailoredResumePdf(profile, tailored);
    const safeFile = `${profile.fullName}_${app.companyName}_Resume.pdf`.replace(
      /[^a-zA-Z0-9._-]+/g,
      "_"
    );

    await sendOutreachEmail({
      fromName: profile.fullName,
      to: app.targetEmail,
      subject: app.coverSubject,
      text: app.coverBody,
      pdfFilename: safeFile,
      pdfBuffer,
    });

    const now = new Date();
    const followUp = new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000);
    const updated = await prisma.outreachApplication.update({
      where: { id: app.id },
      data: {
        status: "sent",
        sentAt: now,
        followUpAt: followUp,
      },
    });

    return Response.json({ application: updated, attachedPdf: Boolean(pdfBuffer) });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to send email" },
      { status: 500 }
    );
  }
}
