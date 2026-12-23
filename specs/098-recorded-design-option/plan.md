# Implementation plan: The recorded design option (098)

## Decisions (lead, 2026-12-23)

- **D1, the field:** `designOption: z.string().min(1).optional()` at the top level of the plan, in
  `packages/plan-schema`. It is a record of a choice, not an input to rendering: nothing but design
  reads it. `DesignOptionSchema`'s "not persisted" comment says that only the id is kept.
- **D2, one place decides:** `runDesign` resolves the option once, before it branches to the
  managed clouds, and passes it on as `optionId`. The AWS, Azure and Google Cloud designs only add
  the field to the plan they write.
- **D3, opt-in reuse:** `RunDesignOptions` gets `reuseRecorded?: boolean`, set only by the CLI's
  `design`. `env add` and previews design a new environment and keep using the recommendation.
- **D4, the target check:** the recorded option is reused only when its `target` (provider,
  location, server type) equals the existing plan's. Retarget, resize and moves stay unchanged and
  need not know the field.
- **D5, a plan with no field:** today's behaviour, the recommendation, with today's message.

## Constitution check

No approval, plan hash or secret handling changes. The field is part of the plan file, so a changed
choice shows in the plan's diff. An id holds a provider, a server type and a location, or a fixed
word; never an address or a name the user gave.
