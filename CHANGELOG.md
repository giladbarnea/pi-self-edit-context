# Changelog

<!-- Pi shows new entries after an update: what's new for the user (improvements, fixes, breaking changes), in one to three short lines. Add yours at the top, under "## Unreleased"; the release writes the version number. -->

## Unreleased

- Fitted contexts drop statements that were overturned later, unless knowing them helps to understand the correct one.

## 0.1.18

- Repeat fits choose again from the whole window and carry much less from one fit to the next.

## 0.1.17

- `context_outline({hidden: true})` shows folds where their entries were, with their IDs and notes. It replaces `{removed: true}`.
- Faster in very long sessions: a tool round no longer makes Pi read the whole session again for Self Edit, unless an edit is waiting.

## 0.1.16

- New: the `fit-context` skill has a command, `offline.sh`, that fits a stopped session. Offline fits no longer need another tool.
- Self Edit now keeps its session's file open while Pi runs, so `offline.sh` can refuse a session that is in use.

## 0.1.15

- Fixed: when an edit clears away an outline that was refused or failed, its note now says so. It used to describe an outline that was never shown.
