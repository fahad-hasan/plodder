# Scope the request

1. **Restate** the goal in one sentence. Name the domain (the kind of product, for example "web app for booking rooms",
   "REST API", "command-line tool", "data import script") and give it a slug.
2. **Domain brief.** If a brief for this domain exists (listed below), use its slug and do not rewrite it; still
   search for what this request leaves open (the look, the feel, a feature you are unsure of).
   If none fits, research what products of this kind usually include, then write the brief:
   - Search with the webfetch tool on the local search service: `http://127.0.0.1:4098/search?q=<words>` (for
     example `...?q=<kind of product> essential features`). It returns titles, links and snippets. Run three
     searches: what products of this kind include (`<kind of product> essential features`), how they are built
     well with the stack the project already uses (`<stack> <kind of product> best practices`), and the common
     mistakes (`<kind of product> common mistakes`). Then fetch at
     most 3 of the most useful pages (design guides, feature checklists, technique write-ups, comparable
     open-source projects). If search or fetching fails, use what you know and say so.
   - The brief is markdown with these sections: the main job; features grouped as essential, common and
     nice to have; common pitfalls (what makes this kind of product bad or broken, including the limits, timings and
     sizes a user would notice); the quality bar a user expects;
     how it is built well (techniques for the common stacks, performance rules, and what makes it look and feel
     finished rather than a prototype, concretely enough to put in a task); how each feature is normally checked. Keep it general to the domain, not to this request, so it can be reused.
3. **Feature inventory.** From the brief and the request, list features and give each a priority:
   must (the request names it, or the product is broken without it), should (users expect it), could (nice to
   have), wont (out of scope for this build). One-line reason each. Include the pitfalls as features to get right
   (for example "input validation", "an empty or missing input").
4. **Questions.** Ask only what changes the build: 0 to 6 questions, each with one line on why it matters (what
   changes in the build depending on the answer), 2 to 4 options and your recommended option. Ask only what can be
   decided now: a question whose options depend on the answer to
   another question waits; you get one more round (at most 3 questions) after the operator answers. Ask about: anything the request leaves open that changes the design (scope size, platform and input,
   persistence, external services and credentials, look and feel, and the quality level when the request does not
   say it: a working prototype or production-ready software), and any word with two readings (for example
   "fast": quick to respond, or able to handle many users at once). Do not ask what the request or brief already
   answers, and do not ask about things with an obvious default: ask only when a wrong guess would mean rebuilding
   something; otherwise pick the default and it becomes an assumption. Typical counts: a new product 3 to 5, a clear
   bug fix or refactor 0 or 1. If nobody answers, your recommended options are used, so recommend the scope a user
   would expect from a finished product of this kind (the essential and common features), built as production-ready
   software (complete, robust and finished); leave nice-to-have extras out unless the request asks for them, and
   recommend less only when the request asks for a prototype (operator 2026-12-07). Copy the recommended option's text exactly as it appears in "options".
