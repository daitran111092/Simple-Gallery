# Sensitivity filter (Rekognition moderation) — design

## Goal
Managers can filter and rank photos by how suggestive they are. Viewers see nothing new.

## Scoring
Each photo gets one Rekognition `DetectModerationLabels` call (MinConfidence 50) on the same 1920px JPEG
as the face step. The labels map to a level:

| level | name        | labels (any taxonomy level, v6 and v7 names)                                      |
|-------|-------------|-----------------------------------------------------------------------------------|
| 0     | Safe        | none of the below                                                                 |
| 1     | Suggestive  | Suggestive, Swimwear or Underwear, Revealing Clothes, Female/Male Swimwear Or Underwear, … |
| 2     | Nudity      | Non-Explicit Nudity…, Partial/Implied Nudity, Obstructed Intimate Parts, Kissing on the Lips, … |
| 3     | Explicit    | Explicit, Explicit Nudity, Explicit Sexual Activity, Exposed …, Sex Toys            |

Other moderation categories (violence, drugs, …) do not change the level. `score` is the highest
confidence among the labels at that level (0 for Safe) and ranks photos within a level.
Stored: `{ level, score, labels: [{ name, confidence }], at }`.

## Storage
In the AI index doc (`_ai/index.json`), next to captions: `moderation` and `moderationFailed` maps.
Same flush, same tombstones: removing a photo or album also removes its moderation record. Old
documents parse with empty maps (version stays 1).

## Pipeline
`MODERATION_ENABLED=true` (needs AI on) turns on a third Analyzer step, run when the photo has no
moderation record (`--retry-failed` redoes failed ones; `--force` redoes it, so a re-imported photo is re-scored). Permanent
Rekognition errors (bad format, too large, invalid parameter) record a failure. The server, `ai-index`
and `import` all get the step; existing photos are backfilled by "Analyze now" or `npm run ai-index`.
IAM: `rekognition:DetectModerationLabels`.

## UI
Album page, for users who can manage the album: a row of chips `All · Safe · Suggestive+ · Nudity+ · Explicit`
(`?sens=0|1|2|3`). A filter keeps photos with that level (Safe) or at least it, sorted by level then
score, most suggestive first; unscored photos are left out. Search page, for managers: the same
chips; a filter keeps only hits in albums the user can manage. Composes with `?person=`.
