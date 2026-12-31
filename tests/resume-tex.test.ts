import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildResumeTex, escapeTex } from "../src/lib/resume-tex";

describe("resume-tex", () => {
  it("escapes special LaTeX characters safely", () => {
    assert.equal(escapeTex("C++ & 95% #1 $50_k {a}"), "C++ \\& 95\\% \\#1 \\$50\\_k \\{a\\}");
  });

  it("generates an Overleaf-ready .tex document with all sections and real locations", () => {
    const tex = buildResumeTex(
      {
        fullName: "Priyankar Majumdar",
        email: "test@example.com",
        phone: "+91-7838600723",
        location: "New Delhi, India",
        linkedin: "https://linkedin.com/in/priyankar-majumdar",
        github: "https://github.com/Sushitrashhhh",
        portfolio: "https://priyankar.vercel.app",
        education:
          "B.Tech in Computer Science and Engineering (7.4 CGPA), Maharshi Dayanand University, Rohtak, Haryana (Aug 2023 – Aug 2027)",
        experienceJson: [
          {
            role: "Machine Learning Intern",
            company: "Sentix Security Pvt. Ltd., IIITD",
            duration: "November 2025 – May 2026",
            location: "New Delhi, Delhi",
            bullets: ["Cut latency by 30% using Pinecone & FastAPI."],
          },
        ],
        projectsJson: [
          {
            name: "CompactPy",
            tech: "Python, tiktoken",
            bullets: ["Achieved 95%+ token reduction with sub-50ms latency."],
          },
        ],
        rawResumeText: `TECHNICAL SKILLS
Languages: Python, TypeScript
ACHIEVEMENTS
- AMD Hackathon: Ranked #51 out of 4,894 teams.`,
      },
      {
        targetTitle: "AI / ML Intern",
        summary: "CS student",
        skills: ["Python", "TypeScript"],
        projects: [
          {
            name: "CompactPy",
            tech: "Python, tiktoken",
            link: "https://github.com/unverified/hallucinated",
            bullets: ["Achieved 95%+ token reduction with sub-50ms latency."],
          },
        ],
        experience: [],
      }
    );

    assert.ok(tex.includes("\\documentclass[letterpaper,11pt]{article}"));
    assert.ok(tex.includes("\\section{Education}"));
    assert.ok(tex.includes("\\section{Experience}"));
    assert.ok(tex.includes("New Delhi, Delhi"));
    assert.ok(!tex.includes("unverified/hallucinated"));
    assert.ok(tex.includes("30\\%"));
    assert.ok(tex.includes("95\\%+"));
    assert.ok(tex.includes("\\#51"));
    assert.ok(tex.includes("\\end{document}"));
  });
});
