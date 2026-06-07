# Stub backend standing in for the real ZapResume engine that lives on Replit.
# It returns the same JSON shapes the engine produces, with deterministic values
# so the local demo looks identical on every run. No auth, no database.

from flask import Flask, jsonify, request

app = Flask(__name__)


def _score_payload():
    return {
        "ats_score": 73,
        "missing_keywords": [
            "Kubernetes",
            "CI/CD",
            "Terraform",
            "GraphQL",
            "stakeholder management",
        ],
        "improvement_suggestions": [
            "Quantify your impact with concrete metrics (e.g. 'reduced build times by 40%').",
            "Move your most relevant technical skills into the top third of the resume.",
            "Mirror the exact phrasing from the job description for core requirements.",
            "Add a short summary that names the target role and years of experience.",
        ],
        "key_skills": [
            "Python",
            "REST APIs",
            "PostgreSQL",
            "Docker",
            "AWS",
        ],
    }


def _patch_payload():
    return {
        "estimated_match_after": 91,
        "skills_rewrite": (
            "Python, REST & GraphQL APIs, PostgreSQL, Docker, Kubernetes, AWS, "
            "Terraform, CI/CD (GitHub Actions), automated testing"
        ),
        "summary_rewrite": (
            "Backend engineer with 5+ years building scalable Python services and "
            "REST/GraphQL APIs. Shipped containerized workloads to AWS via Kubernetes "
            "and Terraform, and cut deployment time 40% by introducing CI/CD pipelines."
        ),
        "experience_patches": [
            "Led migration of a monolith to containerized microservices on Kubernetes, "
            "improving deploy frequency from weekly to daily.",
            "Built and maintained CI/CD pipelines with GitHub Actions, reducing average "
            "build-to-deploy time by 40%.",
            "Provisioned reproducible infrastructure with Terraform across three AWS "
            "environments, eliminating manual setup drift.",
        ],
        "job_required_but_not_visible": [
            "Kubernetes",
            "Terraform",
            "CI/CD",
            "GraphQL",
        ],
    }


def _cover_letter():
    return (
        "Dear Hiring Manager,\n\n"
        "I'm excited to apply for the Backend Engineer role on your team. Over the past "
        "five years I've built and operated Python services that handle millions of "
        "requests a day, and I've found that the work I enjoy most lives exactly where "
        "your job description focuses: reliable APIs, clean infrastructure, and shipping "
        "fast without breaking things.\n\n"
        "In my current role I led the migration of a aging monolith to containerized "
        "microservices on Kubernetes, which raised our deploy frequency from weekly to "
        "daily. Along the way I introduced CI/CD pipelines with GitHub Actions that cut "
        "our build-to-deploy time by 40%, and standardized our AWS environments with "
        "Terraform so that spinning up a new service became a ten-minute task instead of "
        "a two-day one.\n\n"
        "What draws me to your team specifically is the emphasis on owning systems "
        "end to end. I'm comfortable moving between writing the GraphQL layer, tuning "
        "PostgreSQL queries, and debugging a flaky deployment at 2 a.m. I care about "
        "leaving codebases more legible than I found them, and about mentoring the "
        "engineers around me to do the same.\n\n"
        "I'd welcome the chance to talk about how I can help your team ship more "
        "confidently. Thank you for your time and consideration.\n\n"
        "Sincerely,\n"
        "Alex Morgan"
    )


@app.post("/internal/score")
def score():
    request.get_json(silent=True)  # {resume_text, job_description}
    return jsonify(_score_payload())


@app.post("/internal/patch")
def patch():
    request.get_json(silent=True)
    return jsonify(_patch_payload())


@app.post("/internal/cover-letter")
def cover_letter():
    request.get_json(silent=True)
    return jsonify({"cover_letter": _cover_letter()})


@app.post("/internal/apply")
def apply():
    request.get_json(silent=True)
    return jsonify(
        {
            "score": _score_payload(),
            "patch": _patch_payload(),
            "cover_letter": _cover_letter(),
        }
    )


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000)
