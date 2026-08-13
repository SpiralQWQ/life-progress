## Summary
<!-- What does this PR do, and why? Keep it short. -->

## Related issue
<!-- Link the issue this closes, if any: Fixes #123 -->

## Changes
- <!-- bullet list of concrete changes -->

## Testing
- [ ] `npm test` passes (8 verification scripts)
- [ ] `npm start` launches without errors
- [ ] Manual check of the affected feature (describe what you tested)

## Privacy / security check
- [ ] No hardcoded API keys, tokens, or credentials
- [ ] No absolute local paths (use `__dirname`-relative or dynamic paths)
- [ ] New IPC commands are added to the `CMD_WHITELIST` in `src/preload.js`
- [ ] New hardcoded colors are defined as CSS variables
- [ ] No new cloud-API calls bypass the privacy-exclusion mechanisms

## Checklist
- [ ] Code follows existing conventions (thin handlers, business logic in `services/`)
- [ ] `CHANGELOG.md` / `CHANGELOG_zh.md` updated for user-visible changes
- [ ] Docs updated if behavior changed (README, etc.)
