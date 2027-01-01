import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import nodemailer from "nodemailer";
import { classifyViableOutreachEmail } from "@/lib/email-filter";
import { verifyEmailDeliverable } from "@/lib/email-verifier";
import {
  assertOutboundEmailAllowed,
  isOutreachDryRun,
  isOutreachEnabled,
} from "@/lib/outreach-guard";
import { resolvePythonExecutable } from "@/lib/python-env";
import {
  buildResumeHtml,
  type ProfileHeader,
  type TailoredResumeData,
} from "@/lib/resume-pdf";

export function renderHtmlToPdfBuffer(html: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tmpDir = os.tmpdir();
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const htmlPath = path.join(tmpDir, `resume_${id}.html`);
    const pdfPath = path.join(tmpDir, `resume_${id}.pdf`);
    fs.writeFileSync(htmlPath, html, "utf-8");

    const pyExe = resolvePythonExecutable();
    const script = [
      "from pathlib import Path",
      "from playwright.sync_api import sync_playwright",
      "import sys",
      "with sync_playwright() as p:",
      "  b = p.chromium.launch(headless=True)",
      "  pg = b.new_page()",
      "  pg.goto(Path(sys.argv[1]).resolve().as_uri(), wait_until='load')",
      "  pg.evaluate('() => document.fonts.ready')",
      "  pg.pdf(path=sys.argv[2], format='A4', print_background=True, prefer_css_page_size=True, tagged=True)",
      "  b.close()",
    ].join("\n");

    const child = spawn(/*turbopackIgnore: true*/ pyExe, ["-c", script, htmlPath, pdfPath]);
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("close", (code) => {
      try {
        if (code !== 0 || !fs.existsSync(pdfPath)) {
          reject(new Error(`PDF render failed (${code}): ${stderr.slice(0, 200)}`));
          return;
        }
        resolve(fs.readFileSync(pdfPath));
      } finally {
        try {
          if (fs.existsSync(htmlPath)) fs.unlinkSync(htmlPath);
          if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
        } catch {
          // ignore cleanup
        }
      }
    });
  });
}

export async function renderTailoredResumePdf(
  profile: ProfileHeader,
  tailored: TailoredResumeData
): Promise<{ html: string; pdfBuffer: Buffer | null }> {
  const fontDir = path.resolve("assets", "fonts");
  const hasLocalFonts = fs.existsSync(path.join(fontDir, "cmunrm.ttf"));
  const localFontUrl = hasLocalFonts ? pathToFileURL(fontDir).href : undefined;
  const html = buildResumeHtml(profile, tailored, localFontUrl);
  try {
    const pdfBuffer = await renderHtmlToPdfBuffer(html);
    return { html, pdfBuffer };
  } catch {
    return { html, pdfBuffer: null };
  }
}

export async function sendOutreachEmail(params: {
  fromName: string;
  to: string;
  subject: string;
  text: string;
  pdfFilename?: string;
  pdfBuffer?: Buffer | null;
}) {
  assertOutboundEmailAllowed();

  const user = process.env.GMAIL_USER?.trim();
  const pass = process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, "").trim();
  if (!user || !pass) {
    throw new Error("Missing GMAIL_USER or GMAIL_APP_PASSWORD in environment.");
  }

  const viable = classifyViableOutreachEmail(params.to);
  if (!viable) {
    throw new Error(
      `Blocked non-viable email (${params.to}): sales, support, or generic contact addresses are disallowed.`
    );
  }
  const check = await verifyEmailDeliverable(viable.email);
  if (check.status === "invalid") {
    throw new Error(
      `Blocked undeliverable email (${viable.email}): ${check.reason}.`
    );
  }

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user, pass },
  });

  await transporter.sendMail({
    from: `"${params.fromName}" <${user}>`,
    to: viable.email,
    subject: params.subject,
    text: params.text,
    ...(params.pdfBuffer && params.pdfFilename
      ? {
          attachments: [
            {
              filename: params.pdfFilename,
              content: params.pdfBuffer,
              contentType: "application/pdf",
            },
          ],
        }
      : {}),
  });
}

/**
 * Sends a digest notification to the configured GMAIL_USER inbox itself
 * (e.g. listing portal-only jobs that had no public HR/employee email).
 */
export async function sendSelfDigestEmail(params: {
  subject: string;
  text: string;
}): Promise<void> {
  if (!isOutreachEnabled() || isOutreachDryRun()) {
    console.log("Skipping self-digest email (OUTREACH_ENABLED=false or OUTREACH_DRY_RUN=true).");
    return;
  }
  const user = process.env.GMAIL_USER?.trim();
  const pass = process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, "").trim();
  if (!user || !pass) return;

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user, pass },
  });

  await transporter.sendMail({
    from: `"NCR Startup Scout" <${user}>`,
    to: user,
    subject: params.subject,
    text: params.text,
  });
}
