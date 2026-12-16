# Changelog

## [0.1.0] - unreleased

- Automatic session rotation at a context threshold (`/renew on`), manual rotation (`/renew now`).
- Validated checkpoints (`renew_checkpoint`: status, note, updated, references) with recorded git facts.
- Model, thinking level, active tools and chain state carried into each new session.
- Guards: rotation cap, post-rotation loop guard, completed/blocked detection, Escape cancels.
- Configurable thresholds (tokens or %), prompts and required project checkpoint files.
