import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateTailoredResume } from "../src/lib/resume-validator";

const baseProfile = {
  fullName: "Priyankar Majumdar",
  email: "test@example.com",
  location: "New Delhi, India",
  education:
    "B.Tech in Computer Science and Engineering (7.4 CGPA), Maharshi Dayanand University (Aug 2023 – Aug 2027)",
  summary: "CS student building RAG pipelines and FastAPI services.",
  skills: ["Python", "FastAPI", "TypeScript", "Docker"],
  experienceJson: [
    {
      role: "Machine Learning Intern",
      company: "Sentix Security",
      duration: "Nov 2025 – May 2026",
      bullets: ["Cut retrieval latency by 30% using Pinecone."],
    },
  ],
  projectsJson: [
    {
      name: "CompactPy",
      tech: "Python, tiktoken",
      link: "https://github.com/example/compactpy",
      bullets: ["Achieved 95%+ token reduction with sub-50ms latency."],
    },
  ],
  rawResumeText: "Sentix Security | Nov 2025 – May 2026 | 30% | 95%+ | 50ms | 7.4 CGPA",
};

describe("validateTailoredResume", () => {
  it("passes clean tailored resume preserving original claims", () => {
    const res = validateTailoredResume(baseProfile, {
      targetTitle: "Backend Intern",
      summary: "CS student building FastAPI services and RAG pipelines.",
      skills: ["FastAPI", "Python"],
      experience: [
        {
          role: "Machine Learning Intern",
          company: "Sentix Security",
          duration: "Nov 2025 – May 2026",
          bullets: ["Reduced retrieval latency by 30% with Pinecone pipelines."],
        },
      ],
      projects: [
        {
          name: "CompactPy",
          tech: "Python, tiktoken",
          bullets: ["Delivered 95%+ token reduction at sub-50ms latency."],
        },
      ],
    });
    assert.equal(res.valid, true);
    assert.deepEqual(res.issues, []);
    assert.equal(res.sanitized.projects[0].link, "https://github.com/example/compactpy");
  });

  it("removes fabricated skills and reverts fabricated metrics, companies, and degrees", () => {
    const res = validateTailoredResume(baseProfile, {
      targetTitle: "AI Engineer",
      summary: "PhD graduate who scaled traffic by 87% across 50,000 users.",
      skills: ["Python", "Kubernetes"],
      experience: [
        {
          role: "Staff Engineer",
          company: "Google",
          duration: "Jan 2021 – Present",
          bullets: ["Saved $2M per year."],
        },
      ],
      projects: [
        {
          name: "CompactPy",
          bullets: ["Cut cost by 99.9% for 400 teams."],
        },
        {
          name: "Invented Project",
          bullets: ["Built quantum blockchain."],
        },
      ],
    });
    assert.equal(res.valid, false);
    assert.deepEqual(res.sanitized.skills, ["Python"]);
    assert.equal(res.sanitized.summary, baseProfile.summary);
    assert.equal(res.sanitized.experience[0].company, "Sentix Security");
    assert.equal(res.sanitized.experience[0].duration, "Nov 2025 – May 2026");
    assert.deepEqual(res.sanitized.projects.map((p) => p.name), ["CompactPy"]);
    assert.deepEqual(res.sanitized.projects[0].bullets, baseProfile.projectsJson[0].bullets);
    assert.ok(res.issues.some((i) => i.startsWith("removed_unlisted_skill:Kubernetes")));
    assert.ok(res.issues.some((i) => i.startsWith("reverted_summary_metric:")));
    assert.ok(res.issues.some((i) => i.startsWith("reverted_summary_degree:")));
    assert.ok(res.issues.some((i) => i.startsWith("reverted_experience:")));
    assert.ok(res.issues.some((i) => i.startsWith("removed_unknown_project:Invented Project")));
    assert.ok(res.issues.some((i) => i.startsWith("reverted_project_bullets:CompactPy:")));
  });
});
