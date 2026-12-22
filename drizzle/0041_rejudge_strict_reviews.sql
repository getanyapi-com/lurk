-- From 2026-12-07 a new judge read posts at a threshold fitted on another one's
-- answers, six posts to a request, and turned good leads down as reviews.
-- Marking those verdicts as an older scorer's makes the boot-time rescore judge
-- them again, one post at a time and at the judge's own threshold. One with no
-- fit was turned down by the shared reading, which has not changed.
UPDATE "lead_evaluations"
SET "scorer_version" = "scorer_version" || '+strict'
WHERE "judged_at" >= '2026-12-07 02:19+00'
  AND "decision" = 'review'
  AND "fit" IS NOT NULL
  AND "comment_id" IS NULL;
